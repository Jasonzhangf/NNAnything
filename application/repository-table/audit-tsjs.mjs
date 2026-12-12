import ts from "typescript";
import { posix } from "node:path";
import { scriptLanguages } from "./inputs.mjs";

const opaqueSyntax = new Map([
  [ts.SyntaxKind.ImportEqualsDeclaration, "AUDIT_IMPORT_SCOPE_UNRESOLVED"],
  [ts.SyntaxKind.Decorator, "AUDIT_DYNAMIC_EXECUTION_UNRESOLVED"],
  [ts.SyntaxKind.WithStatement, "AUDIT_DYNAMIC_BINDING_UNRESOLVED"],
]);

const dynamicNames = new Set(["eval", "Function", "AsyncFunction", "GeneratorFunction", "globalThis"]);
const commonJsExtensions = new Set([".cjs", ".cts"]);
const maxModules = 32;
const maxSourceBytes = 8 * 1024 * 1024;
const maxExportLookups = 256;
const exportDiagnostics = new Map([
  [2308, "AUDIT_EXPORT_AMBIGUOUS"],
  [1192, "AUDIT_EXPORT_BINDING_UNRESOLVED"],
  [1203, "AUDIT_EXPORT_BINDING_UNRESOLVED"],
  [2300, "AUDIT_EXPORT_BINDING_UNRESOLVED"],
  [2303, "AUDIT_EXPORT_BINDING_UNRESOLVED"],
  [2305, "AUDIT_EXPORT_BINDING_UNRESOLVED"],
  [2323, "AUDIT_EXPORT_BINDING_UNRESOLVED"],
  [2451, "AUDIT_EXPORT_BINDING_UNRESOLVED"],
  [2459, "AUDIT_EXPORT_BINDING_UNRESOLVED"],
  [2460, "AUDIT_EXPORT_BINDING_UNRESOLVED"],
  [2484, "AUDIT_EXPORT_BINDING_UNRESOLVED"],
  [2528, "AUDIT_EXPORT_BINDING_UNRESOLVED"],
  [2613, "AUDIT_EXPORT_BINDING_UNRESOLVED"],
  [2614, "AUDIT_EXPORT_BINDING_UNRESOLVED"],
]);

function ordinaryFunction(node) {
  return ts.isFunctionDeclaration(node) && node.name && node.body && !node.asteriskToken;
}

function enclosingFunction(node, definitions) {
  let child = node;
  for (let parent = node.parent; parent; child = parent, parent = parent.parent) {
    if (ts.isFunctionLike(parent) || ts.isClassLike(parent)) {
      return child === parent.body ? definitions.get(parent) : undefined;
    }
  }
}

function canWrite(node) {
  for (let current = node, parent = node.parent; parent; current = parent, parent = parent.parent) {
    if (ts.isFunctionLike(parent)) return false;
    if (ts.isBinaryExpression(parent) && parent.left === current &&
      parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
      parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment) return true;
    if ((ts.isForOfStatement(parent) || ts.isForInStatement(parent)) && parent.initializer === current) return true;
    if ((ts.isPrefixUnaryExpression(parent) || ts.isPostfixUnaryExpression(parent)) &&
      (parent.operator === ts.SyntaxKind.PlusPlusToken || parent.operator === ts.SyntaxKind.MinusMinusToken)) return true;
    if (ts.isDeleteExpression(parent)) return true;
    if (ts.isStatement(parent)) return false;
  }
  return false;
}

function importedName(binding, member) {
  const declaration = binding?.declarations?.[0];
  if (!declaration) return;
  if (ts.isImportSpecifier(declaration)) {
    const source = declaration.parent.parent.parent.moduleSpecifier;
    return { source, name: (declaration.propertyName ?? declaration.name).text };
  }
  if (ts.isImportClause(declaration)) return { source: declaration.parent.moduleSpecifier, name: "default" };
  if (ts.isNamespaceImport(declaration) && member) {
    return { source: declaration.parent.parent.moduleSpecifier, name: member };
  }
}

export async function observeTsjs({ file, effectFile, source, names, read }) {
  const path = "/" + file;
  const options = {
    allowJs: true, checkJs: true, noLib: true, noResolve: true, types: [],
    target: ts.ScriptTarget.Latest, module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.Preserve,
    moduleDetection: ts.ModuleDetectionKind.Force,
  };
  const sourceOptions = {
    languageVersion: options.target,
    setExternalModuleIndicator: ts.getSetExternalModuleIndicator(options),
  };
  const sources = new Map();
  const edges = new Map();
  const gaps = [];
  const exportSources = new Map();
  let remaining = maxSourceBytes;
  function at(node, offset = node.getStart()) {
    const ast = node.getSourceFile();
    const { line } = ast.getLineAndCharacterOfPosition(offset);
    return { file: ast.fileName.slice(1), line: line + 1,
      column: Array.from(ast.text.slice(ast.getLineStarts()[line], offset)).length + 1 };
  }
  const unresolved = (node, code, detail) => gaps.push({ ...at(node), code, ...(detail ? { detail } : {}) });
  function capture(name, text) {
    if (sources.has(name)) return;
    remaining -= Buffer.byteLength(text);
    if (sources.size >= maxModules || remaining < 0) throw new Error("Static module snapshot exceeds its budget");
    const ast = ts.createSourceFile(name, text, sourceOptions, true);
    sources.set(name, ast);
    const exportStatements = ast.statements.filter(node => ts.isExportDeclaration(node) ||
      ts.isExportAssignment(node) || ts.hasSyntacticModifier(node, ts.ModifierFlags.Export));
    if (exportStatements.length > 0) {
      exportSources.set(ast, exportStatements.filter(node => ts.isExportDeclaration(node) &&
        !node.exportClause && !node.isTypeOnly && node.moduleSpecifier));
    }
    for (const diagnostic of ast.parseDiagnostics) {
      gaps.push({ ...at(ast, diagnostic.start ?? 0), code: "AUDIT_SOURCE_PARSE_FAILED",
        detail: ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n") });
    }
    for (const node of ast.statements) {
      if (!(ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) || !node.moduleSpecifier) continue;
      const specifier = node.moduleSpecifier;
      try {
        if (node.attributes || !ts.isStringLiteral(specifier) || !/^\.\.?\//u.test(specifier.text) || /[?#%\\\x00-\x1f]/u.test(specifier.text)) {
          throw new Error("Expected an exact relative ESM file");
        }
        const rel = posix.join(posix.dirname(name.slice(1)), specifier.text);
        const extension = posix.extname(rel);
        if (!scriptLanguages.has(extension)) throw new Error("Expected an explicit supported source extension");
        if (commonJsExtensions.has(extension) || commonJsExtensions.has(posix.extname(name))) {
          throw new Error("CommonJS module links require runtime binding evidence");
        }
        const target = "/" + rel;
        if (!sources.has(target)) capture(target, read(rel));
        edges.set(specifier, { resolvedFileName: target, extension });
      } catch (error) {
        unresolved(specifier, "AUDIT_IMPORT_SCOPE_UNRESOLVED", error.message);
      }
    }
  }
  capture(path, source);
  if (!sources.has("/" + effectFile)) {
    return { declarations: [], calls: [], gaps: [...gaps, { file: effectFile, code: "AUDIT_EFFECT_MODULE_UNOBSERVED" }] };
  }
  if (gaps.some(gap => gap.code === "AUDIT_SOURCE_PARSE_FAILED")) return { declarations: [], calls: [], gaps };
  const ast = sources.get(path);
  const host = {
    getSourceFile: name => sources.get(name), readFile: name => sources.get(name)?.text,
    fileExists: name => sources.has(name), getCurrentDirectory: () => "/", getDefaultLibFileName: () => "",
    getCanonicalFileName: name => name, useCaseSensitiveFileNames: () => true, getNewLine: () => "\n",
    resolveModuleNameLiterals: specifiers => specifiers.map(specifier => ({ resolvedModule: edges.get(specifier) })),
  };
  // Source comments can suppress compiler messages without changing the module's bindings.
  for (const unit of exportSources.keys()) {
    unit.checkJsDirective = undefined;
    unit.commentDirectives = undefined;
  }
  const program = ts.createProgram([...sources.keys()], options, host);
  const checker = program.getTypeChecker();
  const invalidExportSources = new Set();
  for (const unit of exportSources.keys()) {
    for (const diagnostic of program.getSemanticDiagnostics(unit)) {
      const code = exportDiagnostics.get(diagnostic.code);
      if (!code) continue;
      if (code === "AUDIT_EXPORT_BINDING_UNRESOLVED") invalidExportSources.add(unit);
      gaps.push({ ...at(unit, diagnostic.start ?? 0), code,
        detail: ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n") });
    }
  }
  const bindingAt = node => {
    if (ts.isShorthandPropertyAssignment(node.parent) && node.parent.name === node) {
      return checker.getShorthandAssignmentValueSymbol(node.parent);
    }
    if (ts.isExportSpecifier(node.parent) && (node.parent.propertyName ?? node.parent.name) === node) {
      return checker.getExportSpecifierLocalTargetSymbol(node.parent);
    }
    return checker.getSymbolAtLocation(node);
  };
  const resolved = binding => binding && (binding.flags & ts.SymbolFlags.Alias) ? checker.getAliasedSymbol(binding) : binding;
  const namespaceImport = node => ts.isIdentifier(node) && bindingAt(node)?.declarations?.some(ts.isNamespaceImport);
  function verifiesExport(route, expected) {
    if (!route) return false;
    const unknown = Symbol();
    const active = new Set();
    let remainingLookups = maxExportLookups;
    function fromModule({ source: specifier, name }) {
      const unit = sources.get(edges.get(specifier)?.resolvedFileName);
      if (remainingLookups-- <= 0 || !unit || invalidExportSources.has(unit)) return unknown;
      const key = JSON.stringify([unit.fileName, name]);
      if (active.has(key)) return unknown;
      active.add(key);
      try {
        return inModule(unit, name);
      } finally {
        active.delete(key);
      }
    }
    function inModule(unit, name) {
      // Read the compiler's explicit exports. Its flattened export list can hide competing stars.
      const exported = checker.getSymbolAtLocation(unit)?.exports?.get(ts.escapeLeadingUnderscores(name));
      if (!exported) {
        if (name === "default") return;
        let origin;
        for (const star of exportSources.get(unit) ?? []) {
          const candidate = fromModule({ source: star.moduleSpecifier, name });
          if (candidate === undefined) continue;
          if (candidate === unknown || (origin !== undefined && origin !== candidate)) return unknown;
          origin = candidate;
        }
        return origin;
      }
      if (exported.declarations?.length !== 1) return unknown;
      const [declaration] = exported.declarations;
      if (ts.isExportSpecifier(declaration)) {
        const statement = declaration.parent.parent;
        if (statement.isTypeOnly || declaration.isTypeOnly) return unknown;
        if (statement.moduleSpecifier) {
          return fromModule({ source: statement.moduleSpecifier, name: (declaration.propertyName ?? declaration.name).text }) ?? unknown;
        }
      }
      const defaultExpression = ts.isExportAssignment(declaration);
      const local = ts.isExportSpecifier(declaration) ? checker.getExportSpecifierLocalTargetSymbol(declaration)
        : defaultExpression && ts.isIdentifier(declaration.expression) ? bindingAt(declaration.expression) : exported;
      const imported = importedName(local);
      const input = imported ? fromModule(imported) ?? unknown : resolved(local) === expected ? expected : unknown;
      // Prove the expression's input before publishing its independent default binding.
      return input === unknown || !defaultExpression ? input : declaration;
    }
    const origin = fromModule(route);
    return origin !== undefined && origin !== unknown;
  }
  const requested = new Set(names);
  const definitions = new Map();
  const bound = new Map();
  for (const node of [...sources.values()].flatMap(unit => [...unit.statements])) {
    if (!ordinaryFunction(node)) continue;
    const binding = bindingAt(node.name);
    if (binding?.declarations?.length !== 1) {
      if (requested.has(node.name.text)) unresolved(node.name, "AUDIT_BINDING_UNRESOLVED");
      continue;
    }
    const item = { symbol: node.name.text, ...at(node.name) };
    definitions.set(node, item);
    bound.set(binding, item);
  }

  const changed = new Set();
  let bindingMayChange = false;
  const inspect = node => {
    const syntaxGap = opaqueSyntax.get(node.kind);
    if (syntaxGap) unresolved(node, syntaxGap);
    if (ts.isWithStatement(node)) bindingMayChange = true;
    if (ts.isIdentifier(node)) {
      const binding = bindingAt(node);
      if (dynamicNames.has(node.text) && !binding) {
        bindingMayChange = true;
        unresolved(node, "AUDIT_DYNAMIC_BINDING_UNRESOLVED");
      }
      const target = resolved(binding);
      if (bound.has(target) && canWrite(node)) {
        changed.add(target);
        unresolved(node, "AUDIT_BINDING_REASSIGNED");
      }
    }
    ts.forEachChild(node, inspect);
  };
  for (const unit of sources.values()) inspect(unit);

  const calls = [];
  const consume = node => {
    if (ts.isCallExpression(node) || ts.isNewExpression(node) || ts.isTaggedTemplateExpression(node)) {
      const expr = ts.isTaggedTemplateExpression(node) ? node.tag : node.expression;
      const namespace = ts.isPropertyAccessExpression(expr) && namespaceImport(expr.expression);
      const candidate = ts.isIdentifier(expr) ? bindingAt(expr) : namespace && !expr.questionDotToken
        ? bindingAt(expr.name) : undefined;
      const binding = resolved(candidate);
      const target = bound.get(binding);
      const protectedCall = target?.file === effectFile && requested.has(target.symbol);
      // Use the pinned compiler's alias provenance, including export-type and namespace aliases.
      const namespaceBinding = namespace ? bindingAt(expr.expression) : undefined;
      const typeOnly = candidate && checker.getTypeOnlyAliasDeclaration(candidate, ts.SymbolFlags.Value)
        || (namespaceBinding && checker.getTypeOnlyAliasDeclaration(namespaceBinding, ts.SymbolFlags.Value));
      if (typeOnly) {
        unresolved(expr, "AUDIT_TYPE_ONLY_TARGET_UNRESOLVED");
      } else if (!ts.isCallExpression(node) || !target || changed.has(binding) || node.questionDotToken || bindingMayChange
        || (protectedCall && target.file !== file &&
          !verifiesExport(importedName(namespaceBinding ?? candidate, namespace ? expr.name.text : undefined), binding))) {
        unresolved(expr, "AUDIT_CALL_TARGET_UNRESOLVED");
      } else if (protectedCall) {
        const caller = enclosingFunction(node, definitions);
        if (!caller) unresolved(expr, "AUDIT_CALLER_SCOPE_UNRESOLVED");
        else calls.push({ caller: caller.symbol, callee: target.symbol, calleeFile: target.file, ...at(expr) });
      }
    }
    if (ts.isIdentifier(node)) {
      const binding = resolved(bindingAt(node));
      const boundTarget = bound.get(binding);
      const declaration = ts.isFunctionDeclaration(node.parent) && node.parent.name === node;
      const directMember = ts.isPropertyAccessExpression(node.parent) && node.parent.name === node &&
        ts.isCallExpression(node.parent.parent) && node.parent.parent.expression === node.parent;
      const direct = directMember || (ts.isCallExpression(node.parent) && node.parent.expression === node);
      const alias = ts.isImportSpecifier(node.parent) || ts.isImportClause(node.parent) || ts.isExportSpecifier(node.parent);
      if (namespaceImport(node) && !ts.isNamespaceImport(node.parent) &&
        !(ts.isPropertyAccessExpression(node.parent) && node.parent.expression === node)) {
        unresolved(node, "AUDIT_NAMESPACE_REFERENCE_UNRESOLVED");
      }
      if (!declaration && !direct && !alias && ((requested.has(boundTarget?.symbol) && boundTarget.file === effectFile)
        || (!binding && requested.has(node.text)))) {
        unresolved(node, "AUDIT_REFERENCE_UNRESOLVED");
      }
    }
    ts.forEachChild(node, consume);
  };
  consume(ast);
  return { declarations: [...definitions.values()], calls, gaps };
}
