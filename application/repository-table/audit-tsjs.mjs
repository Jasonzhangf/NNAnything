import ts from "typescript";

const opaqueSyntax = new Map([
  [ts.SyntaxKind.ImportDeclaration, "AUDIT_IMPORT_SCOPE_UNRESOLVED"],
  [ts.SyntaxKind.ImportEqualsDeclaration, "AUDIT_IMPORT_SCOPE_UNRESOLVED"],
  [ts.SyntaxKind.Decorator, "AUDIT_DYNAMIC_EXECUTION_UNRESOLVED"],
  [ts.SyntaxKind.WithStatement, "AUDIT_DYNAMIC_BINDING_UNRESOLVED"],
]);

const dynamicNames = new Set(["eval", "Function", "AsyncFunction", "GeneratorFunction", "globalThis"]);

function ordinaryFunction(node) {
  return ts.isFunctionDeclaration(node) && node.name && node.body && !node.asteriskToken &&
    !node.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.AsyncKeyword);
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

export async function observeTsjs({ file, source, names }) {
  const path = "/" + file;
  const options = {
    allowJs: true, noLib: true, noResolve: true, types: [],
    target: ts.ScriptTarget.Latest, module: ts.ModuleKind.ESNext,
  };
  const ast = ts.createSourceFile(path, source, options.target, true);
  const host = ts.createCompilerHost(options);
  host.getSourceFile = name => name === path ? ast : undefined;
  const checker = ts.createProgram([path], options, host).getTypeChecker();
  const bindingAt = node => {
    if (ts.isShorthandPropertyAssignment(node.parent) && node.parent.name === node) {
      return checker.getShorthandAssignmentValueSymbol(node.parent);
    }
    if (ts.isExportSpecifier(node.parent) && (node.parent.propertyName ?? node.parent.name) === node) {
      return checker.getExportSpecifierLocalTargetSymbol(node.parent);
    }
    return checker.getSymbolAtLocation(node);
  };
  const starts = ast.getLineStarts();
  const at = offset => {
    const { line } = ast.getLineAndCharacterOfPosition(offset);
    return { line: line + 1, column: Array.from(source.slice(starts[line], offset)).length + 1 };
  };
  const gaps = ast.parseDiagnostics.map(item => ({
    file, ...at(item.start ?? 0), code: "AUDIT_SOURCE_PARSE_FAILED",
    detail: ts.flattenDiagnosticMessageText(item.messageText, "\n"),
  }));
  if (gaps.length) return { declarations: [], calls: [], gaps };

  const unresolved = (node, code) => gaps.push({ file, ...at(node.getStart(ast)), code });
  const requested = new Set(names);
  const definitions = new Map();
  const bound = new Map();
  for (const node of ast.statements) {
    if (!ordinaryFunction(node)) continue;
    const binding = bindingAt(node.name);
    if (binding?.declarations?.length !== 1) {
      if (requested.has(node.name.text)) unresolved(node.name, "AUDIT_BINDING_UNRESOLVED");
      continue;
    }
    const item = { symbol: node.name.text, ...at(node.name.getStart(ast)) };
    definitions.set(node, item);
    bound.set(binding, item);
  }

  const changed = new Set();
  let bindingMayChange = false;
  const inspect = node => {
    const syntaxGap = opaqueSyntax.get(node.kind);
    if (syntaxGap) unresolved(node, syntaxGap);
    if (ts.isExportDeclaration(node) && node.moduleSpecifier) unresolved(node, "AUDIT_IMPORT_SCOPE_UNRESOLVED");
    if (ts.isWithStatement(node)) bindingMayChange = true;
    if (ts.isIdentifier(node)) {
      const binding = bindingAt(node);
      if (dynamicNames.has(node.text) && !binding) {
        bindingMayChange = true;
        unresolved(node, "AUDIT_DYNAMIC_BINDING_UNRESOLVED");
      }
      if (bound.has(binding) && canWrite(node)) {
        changed.add(binding);
        unresolved(node, "AUDIT_BINDING_REASSIGNED");
      }
    }
    ts.forEachChild(node, inspect);
  };
  inspect(ast);

  const calls = [];
  const consume = node => {
    if (ts.isCallExpression(node) || ts.isNewExpression(node) || ts.isTaggedTemplateExpression(node)) {
      const expr = ts.isTaggedTemplateExpression(node) ? node.tag : node.expression;
      const binding = ts.isIdentifier(expr) ? bindingAt(expr) : undefined;
      const target = bound.get(binding);
      if (!ts.isCallExpression(node) || !target || changed.has(binding) || node.questionDotToken || bindingMayChange) {
        unresolved(expr, "AUDIT_CALL_TARGET_UNRESOLVED");
      } else if (requested.has(target.symbol)) {
        const caller = enclosingFunction(node, definitions);
        if (!caller) unresolved(expr, "AUDIT_CALLER_SCOPE_UNRESOLVED");
        else calls.push({ caller: caller.symbol, callee: target.symbol, ...at(expr.getStart(ast)) });
      }
    }
    if (ts.isIdentifier(node) && requested.has(node.text)) {
      const binding = bindingAt(node);
      const declaration = ts.isFunctionDeclaration(node.parent) && node.parent.name === node;
      const direct = ts.isCallExpression(node.parent) && node.parent.expression === node;
      if (!declaration && !direct && (bound.has(binding) || !binding)) {
        unresolved(node, "AUDIT_REFERENCE_UNRESOLVED");
      }
    }
    ts.forEachChild(node, consume);
  };
  consume(ast);
  return { declarations: [...definitions.values()], calls, gaps };
}
