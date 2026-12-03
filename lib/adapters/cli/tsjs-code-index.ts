import { dirname, join, relative, resolve } from "node:path";
import { isBuiltin } from "node:module";
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import ts from "typescript";
import type { TsJsSpan } from "../../filters/tsjs-symbol-table-policy.js";
import type { TsJsLexicalProducerSourceBinding } from "../../training/unified-step-context-builder.js";
import { repoRelative } from "./source-path.js";
import { tsJsCodePointOffsets } from "./tsjs-symbol-table-adapter.js";

export const tsjsFilePattern = /\.(?:[cm]?[jt]s|[jt]sx)$/i;

export type TsJsSourceView = Pick<ts.ModuleResolutionHost, "fileExists" | "readFile" | "directoryExists" | "getDirectories" | "realpath">;

class CompilerConfigError extends Error {}

function compilerConfig(view: TsJsSourceView, file: string) {
  const config = ts.readConfigFile(file, view.readFile);
  if (config.error) throw new CompilerConfigError(ts.flattenDiagnosticMessageText(config.error.messageText, "\n"));
  const parsed = ts.parseJsonConfigFileContent(config.config, {
    useCaseSensitiveFileNames: ts.sys.useCaseSensitiveFileNames,
    fileExists: view.fileExists,
    readFile: view.readFile,
    readDirectory: () => [],
  }, dirname(file), undefined, file);
  const errors = parsed.errors.filter(diagnostic => diagnostic.code !== 18003);
  if (errors.length) throw new CompilerConfigError(errors.map(error => ts.flattenDiagnosticMessageText(error.messageText, "\n")).join("\n"));
  return parsed.options;
}

function configPathFor(root: string, view: TsJsSourceView, nearest: string, explicit?: string): string | null {
  if (explicit !== undefined) return explicit;
  let directory = dirname(nearest);
  for (;;) {
    for (const name of ["tsconfig.json", "jsconfig.json"]) {
      const file = join(directory, name);
      if (view.fileExists(file)) return file;
    }
    if (directory === root) break;
    const parent = dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  return null;
}

function optionsFor(view: TsJsSourceView, config: string | null) {
  return config === null
    ? { module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext }
    : compilerConfig(view, config);
}

function location(root: string, node: ts.Node) {
  const source = node.getSourceFile();
  const start = source.getLineAndCharacterOfPosition(node.getStart(source));
  const end = source.getLineAndCharacterOfPosition(node.getEnd());
  return {
    file: repoRelative(root, source.fileName) ?? source.fileName,
    line: start.line + 1,
    col: start.character + 1,
    endLine: end.line + 1,
    endCol: end.character + 1,
    offset: node.getStart(source),
    endOffset: node.getEnd(),
  };
}

function declarationName(node: ts.Node): ts.Node | undefined {
  if (ts.isVariableDeclaration(node) || ts.isBindingElement(node) || ts.isParameter(node)
    || ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isClassLike(node)
    || ts.isMethodDeclaration(node) || ts.isPropertyDeclaration(node) || ts.isInterfaceDeclaration(node)
    || ts.isTypeAliasDeclaration(node) || ts.isEnumDeclaration(node) || ts.isEnumMember(node)
    || ts.isModuleDeclaration(node) || ts.isPropertySignature(node) || ts.isMethodSignature(node)
    || ts.isAccessor(node)) return node.name;
  return undefined;
}

function isSourceName(node: ts.Node): node is ts.Identifier | ts.StringLiteral {
  return ts.isIdentifier(node) || ts.isStringLiteral(node);
}

function targetExpression(node: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node)
    || ts.isTypeAssertionExpression(node) || ts.isSatisfiesExpression(node)) node = node.expression;
  return node;
}

function moduleMember(node: ts.Node): string | null | undefined {
  if (!ts.isPropertyAccessExpression(node) && !ts.isElementAccessExpression(node)) return undefined;
  const receiver = targetExpression(node.expression);
  if (!ts.isIdentifier(receiver) || receiver.text !== "module") return undefined;
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  return ts.isStringLiteralLike(node.argumentExpression) ? node.argumentExpression.text : null;
}

function staticCallableDeclaration(symbol: ts.Symbol | undefined): ts.Declaration | undefined {
  const targets = symbol?.declarations?.filter(declaration => {
    if (ts.isFunctionDeclaration(declaration)) return declaration.body !== undefined;
    if (!ts.isVariableDeclaration(declaration) || declaration.initializer === undefined
      || !ts.isVariableDeclarationList(declaration.parent) || !(declaration.parent.flags & ts.NodeFlags.Const)) return false;
    const initializer = targetExpression(declaration.initializer);
    return ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer);
  }) ?? [];
  return targets.length === 1 ? targets[0] : undefined;
}

function executionScope(node: ts.Node): ts.Node {
  for (let owner = node.parent; owner !== undefined; owner = owner.parent) {
    if (ts.isSourceFile(owner) || ts.isFunctionLike(owner)) return owner;
  }
  return node.getSourceFile();
}

function hasPositionalParameters(declaration: ts.Declaration): boolean {
  const node = ts.isVariableDeclaration(declaration) && declaration.initializer !== undefined
    ? targetExpression(declaration.initializer) : declaration;
  if (!ts.isFunctionLike(node)) return false;
  return node.parameters.every(parameter => parameter.dotDotDotToken === undefined
    && (!ts.isIdentifier(parameter.name) || parameter.name.text !== "this"));
}

function kindOf(node: ts.Declaration) {
  if (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node)) return "function";
  if (ts.isMethodDeclaration(node) || ts.isMethodSignature(node)) return "method";
  if (ts.isVariableDeclaration(node) || ts.isBindingElement(node)) return "variable";
  if (ts.isParameter(node)) return "parameter";
  if (ts.isClassLike(node)) return "class";
  if (ts.isInterfaceDeclaration(node)) return "interface";
  return ts.SyntaxKind[node.kind];
}

function accessRole(node: ts.Node): "read" | "write" | "read_write" | "call" | "return" {
  let expression = node;
  if (ts.isPropertyAccessExpression(expression.parent) && expression.parent.name === expression) expression = expression.parent;
  if (ts.isElementAccessExpression(expression.parent) && expression.parent.argumentExpression === expression
    && ts.isStringLiteral(expression)) expression = expression.parent;
  while (ts.isParenthesizedExpression(expression.parent)) expression = expression.parent;
  const parent = expression.parent;
  if ((ts.isCallExpression(parent) || ts.isNewExpression(parent)) && parent.expression === expression) return "call";
  if (ts.isReturnStatement(parent)) return "return";
  if ((ts.isPrefixUnaryExpression(parent) || ts.isPostfixUnaryExpression(parent)) && parent.operand === expression
    && (parent.operator === ts.SyntaxKind.PlusPlusToken || parent.operator === ts.SyntaxKind.MinusMinusToken)) return "read_write";
  if (ts.isBinaryExpression(parent) && parent.left === expression) {
    const operator = parent.operatorToken.kind;
    if (operator === ts.SyntaxKind.EqualsToken) return "write";
    if (operator > ts.SyntaxKind.FirstAssignment && operator <= ts.SyntaxKind.LastAssignment) return "read_write";
  }
  let pattern = expression;
  for (;;) {
    const owner = pattern.parent;
    if (ts.isPropertyAssignment(owner) && owner.initializer === pattern
      || ts.isShorthandPropertyAssignment(owner)
      || ts.isArrayLiteralExpression(owner) || ts.isObjectLiteralExpression(owner)
      || ts.isSpreadElement(owner) || ts.isSpreadAssignment(owner)) {
      pattern = owner;
      continue;
    }
    if (ts.isParenthesizedExpression(owner)) {
      pattern = owner;
      continue;
    }
    if ((ts.isForOfStatement(owner) || ts.isForInStatement(owner)) && owner.initializer === pattern) return "write";
    if (ts.isBinaryExpression(owner) && owner.operatorToken.kind === ts.SyntaxKind.EqualsToken && owner.left === pattern) return "write";
    break;
  }
  return "read";
}

export interface TsJsDependency {
  readonly file: string;
  readonly line: number;
  readonly col: number;
  readonly kind: "import" | "type_import" | "side_effect_import" | "re_export" | "dynamic_import" | "require";
  readonly specifier: string | null;
  readonly expression: string | null;
  readonly target: string | null;
  readonly resolution: "resolved" | "external" | "unresolved" | "dynamic";
}

export function tsjsDependencies(
  root: string, files: readonly string[], view: TsJsSourceView, options?: {
    external?: ReadonlySet<string>;
    tsconfig?: string;
    parsedSources?: ReadonlyMap<string, ts.SourceFile>;
    compilerOptions?: ts.CompilerOptions;
  },
) {
  const edges: TsJsDependency[] = [];
  const reads: { file: string; outcome: "read" | "failed"; diagnostics?: readonly string[] }[] = [];
  const configurations = new Map<string, ts.CompilerOptions>();
  for (const file of files) {
    const absolute = resolve(root, file);
    const observed = options?.parsedSources?.get(file);
    const text = observed === undefined ? view.readFile(absolute) : undefined;
    if (observed === undefined && text === undefined) {
      reads.push({ file, outcome: "failed", diagnostics: ["SOURCE_UNREADABLE"] });
      continue;
    }
    const directory = dirname(absolute);
    let config = options?.compilerOptions ?? configurations.get(directory);
    if (!config) {
      config = optionsFor(view, configPathFor(root, view, absolute, options?.tsconfig));
      configurations.set(directory, config);
    }
    const compilerOptions = config;
    const source = observed ?? ts.createSourceFile(absolute, text!, {
      languageVersion: ts.ScriptTarget.Latest,
      impliedNodeFormat: ts.getImpliedNodeFormatForFile(absolute, undefined, view, compilerOptions),
    }, true);
    const diagnostics = parseDiagnostics(source);
    if (diagnostics.length) {
      reads.push({ file, outcome: "failed", diagnostics });
      continue;
    }
    reads.push({ file, outcome: "read" });
    let nodeRequire = source.impliedNodeFormat === ts.ModuleKind.CommonJS || /\.(?:cjs|cts)$/i.test(file);
    let nodeModule = nodeRequire;
    if (nodeRequire) {
      function checkRequire(node: ts.Node) {
        const callee = ts.isCallExpression(node) ? targetExpression(node.expression) : undefined;
        if (ts.isWithStatement(node) || callee !== undefined && ts.isIdentifier(callee) && callee.text === "eval") {
          nodeRequire = false;
          nodeModule = false;
          return;
        }
        const member = moduleMember(node);
        if (member === null || member === "require") {
          const role = accessRole(node);
          if (role === "write" || role === "read_write" || ts.isDeleteExpression(node.parent)) nodeModule = false;
        }
        if (ts.isIdentifier(node) && (node.text === "require" || node.text === "module")) {
          if (node.text === "module") {
            let receiver: ts.Node = node;
            while (ts.isParenthesizedExpression(receiver.parent)) receiver = receiver.parent;
            const owner = receiver.parent;
            if (!(ts.isPropertyAccessExpression(owner) || ts.isElementAccessExpression(owner)) || owner.expression !== receiver) {
              // A bare module object can escape to an alias or a mutating call.
              nodeModule = false;
            }
          }
          const role = accessRole(node);
          if (declarationName(node.parent) === node || ts.isImportClause(node.parent)
            || ts.isImportSpecifier(node.parent) || ts.isNamespaceImport(node.parent) || ts.isImportEqualsDeclaration(node.parent)
            || role === "write" || role === "read_write") {
            if (node.text === "require") nodeRequire = false;
            if (node.text === "module") nodeModule = false;
          }
        }
        if (nodeRequire || nodeModule) ts.forEachChild(node, checkRequire);
      }
      checkRequire(source);
    }
    function add(node: ts.Node, name: ts.Expression | undefined, kind: TsJsDependency["kind"]) {
      const at = location(root, node);
      const literal = name !== undefined && ts.isStringLiteralLike(name) ? name : null;
      const specifier = literal?.text ?? null;
      const mode = literal === null ? undefined : kind === "require" ? ts.ModuleKind.CommonJS
        : ts.getModeForUsageLocation(source, literal, compilerOptions);
      const resolved = specifier === null ? undefined
        : ts.resolveModuleName(specifier, absolute, compilerOptions, view, undefined, undefined, mode).resolvedModule;
      const target = resolved === undefined ? null : repoRelative(root, resolved.resolvedFileName);
      const external = specifier !== null && ((target === null && (isBuiltin(specifier) || options?.external?.has(specifier) === true))
        || (resolved !== undefined && (resolved.isExternalLibraryImport || target === null)));
      edges.push({
        file, line: at.line, col: at.col, kind, specifier,
        expression: specifier === null ? name?.getText(source) ?? node.getText(source) : null,
        target: external ? null : target,
        resolution: specifier === null ? "dynamic" : external ? "external" : target === null ? "unresolved" : "resolved",
      });
    }
    function visit(node: ts.Node) {
      if (ts.isImportDeclaration(node)) {
        const clause = node.importClause;
        const bindings = clause?.namedBindings;
        const onlyTypes = clause?.isTypeOnly || (clause?.name === undefined && bindings !== undefined
          && ts.isNamedImports(bindings) && bindings.elements.length > 0 && bindings.elements.every(x => x.isTypeOnly));
        add(node, node.moduleSpecifier, clause === undefined ? "side_effect_import" : onlyTypes ? "type_import" : "import");
      } else if (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined) {
        add(node, node.moduleSpecifier, node.isTypeOnly ? "type_import" : "re_export");
      } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
        add(node, node.moduleReference.expression, node.isTypeOnly ? "type_import" : "require");
      } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
        add(node, ts.isStringLiteral(node.argument.literal) ? node.argument.literal : undefined, "type_import");
      } else if (ts.isCallExpression(node)) {
        if (node.expression.kind === ts.SyntaxKind.ImportKeyword) add(node, node.arguments[0], "dynamic_import");
        const callee = targetExpression(node.expression);
        if (ts.isIdentifier(callee) && callee.text === "require") {
          // An explicit CommonJS module without observable rebinding can use
          // Node's require. Other projects retain the unresolved observation.
          add(node, nodeRequire && nodeModule ? node.arguments[0] : undefined, "require");
        }
        const member = moduleMember(callee);
        if (member === "require" || member === null) add(node, nodeModule && member === "require" ? node.arguments[0] : undefined, "require");
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  return { edges, reads };
}

function parseDiagnostics(file: ts.SourceFile) {
  const observed = file as ts.SourceFile & { readonly parseDiagnostics?: readonly ts.Diagnostic[] };
  return (observed.parseDiagnostics ?? []).map(diagnostic => `TS${diagnostic.code}: ${ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")}`);
}

function dynamicScope(file: ts.SourceFile): ts.Node | undefined {
  return ts.forEachChild(file, function inspect(node): ts.Node | undefined {
    if (ts.isWithStatement(node)) return node;
    if (ts.isCallExpression(node)) {
      const target = targetExpression(node.expression);
      if (ts.isIdentifier(target) && target.text === "eval") return node;
    }
    return ts.forEachChild(node, inspect);
  });
}

type Location = ReturnType<typeof location>;
type Declaration = Location & {
  symbolId: string;
  name: string;
  kind: string;
  signature: string;
};
type Reference = Location & {
  role: ReturnType<typeof accessRole>;
  enclosingSymbol: string | null;
  judgment: "known";
  evidence: { target: Declaration; basis: "compiler_symbol"; aliasPath: readonly Location[] };
};
type CallObservation = {
  caller: string;
  callerFile: string;
  callerDeclarationId: string;
  callee: string;
  calleeFile: string | null;
  callSiteRef: string;
  line: number;
  col: number;
  judgment: "known" | "unknown";
  evidence: { source: Location; target: Declaration | null; aliasPath: readonly Location[];
    basis: "compiler_static_binding" | "runtime_dispatch_or_unresolved" };
};
type TsJsIndexInput = {
  root: string;
  files: readonly string[];
  view: TsJsSourceView;
  tsconfig?: string;
  requireValueEvidenceFor?: string;
};

function indexProject(input: TsJsIndexInput, config: string | null) {
  const { root, files, view } = input;
  const options: ts.CompilerOptions = {
    ...optionsFor(view, config),
    allowJs: true, noEmit: true, skipLibCheck: true,
    ...(input.requireValueEvidenceFor === undefined ? {} : { checkJs: true }),
  };
  const failed = new Map<string, readonly string[]>();
  const deferred = new Set<string>();
  const contextual = new Map<string, boolean>();
  function owns(file: string) {
    const cached = contextual.get(file);
    if (cached !== undefined) return cached;
    const same = configPathFor(root, view, file, input.tsconfig) === config;
    contextual.set(file, same);
    return same;
  }
  const defaultHost = ts.createCompilerHost(options, true);
  const standardLibrary = dirname(defaultHost.getDefaultLibFileName(options));
  const sourceReadSet = input.requireValueEvidenceFor === undefined ? null : new Set(files.map(file => resolve(root, file)));
  const host: ts.CompilerHost = {
    ...defaultHost, ...view, getCurrentDirectory: () => root,
    getSourceFile(file, language, onError, shouldCreateNewSourceFile) {
      if (dirname(file) === standardLibrary && /^lib(?:\.[\w.]+)?\.d\.ts$/i.test(relative(standardLibrary, file))) {
        return defaultHost.getSourceFile(file, language, onError, shouldCreateNewSourceFile);
      }
      const relativeFile = repoRelative(root, file);
      if (sourceReadSet !== null && !sourceReadSet.has(file)) {
        if (relativeFile !== null) failed.set(file, ["SOURCE_NOT_IN_OBSERVED_SET"]);
        return undefined;
      }
      // Module resolution options belong to each source's project. Loading a
      // foreign barrel here would resolve its aliases using our options.
      if (relativeFile !== null && !relativeFile.split("/").includes("node_modules") && !owns(file)) {
        deferred.add(relativeFile);
        return undefined;
      }
      const text = view.readFile(file);
      if (text === undefined && relativeFile !== null && tsjsFilePattern.test(relativeFile)
        && !relativeFile.split("/").includes("node_modules")) failed.set(file, ["SOURCE_UNREADABLE"]);
      return text === undefined ? undefined : ts.createSourceFile(file, text, language, true);
    },
  };
  const program = ts.createProgram(files.map(file => resolve(root, file)), options, host);
  const checker = program.getTypeChecker();
  const dynamicSources = new Map<string, Location>();
  const sources = program.getSourceFiles().filter(source => {
    const file = repoRelative(root, source.fileName);
    return file !== null && !file.split("/").includes("node_modules");
  });
  for (const source of sources) {
    const errors = parseDiagnostics(source);
    if (errors.length === 0 && input.requireValueEvidenceFor !== undefined
      && repoRelative(root, source.fileName) === input.requireValueEvidenceFor) {
      for (const error of program.getSemanticDiagnostics(source)) {
        if (error.category === ts.DiagnosticCategory.Error) {
          errors.push(`TS${error.code}: ${ts.flattenDiagnosticMessageText(error.messageText, "\n")}`);
        }
      }
    }
    if (errors.length) failed.set(source.fileName, errors);
    else {
      const dynamic = dynamicScope(source);
      if (dynamic !== undefined) dynamicSources.set(source.fileName, location(root, dynamic));
    }
  }
  const scanned = new Set(sources.map(source => source.fileName));
  for (const file of files) {
    const absolute = resolve(root, file);
    if (!scanned.has(absolute)) failed.set(absolute, ["SOURCE_UNREADABLE"]);
  }
  function directSymbol(node: ts.Node) {
    return ts.isShorthandPropertyAssignment(node.parent) && node.parent.name === node
      ? checker.getShorthandAssignmentValueSymbol(node.parent) : checker.getSymbolAtLocation(node);
  }
  function symbolOf(node: ts.Node) {
    let symbol = directSymbol(node);
    if (symbol !== undefined && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
    return symbol;
  }
  function valueSymbol(symbol: ts.Symbol | undefined) {
    const visited = new Set<ts.Symbol>();
    while (symbol !== undefined && (symbol.flags & ts.SymbolFlags.Alias)) {
      if (visited.has(symbol) || symbol.declarations?.some(ts.isTypeOnlyImportOrExportDeclaration)) return undefined;
      visited.add(symbol);
      symbol = checker.getImmediateAliasedSymbol(symbol);
    }
    return symbol;
  }
  function directImportOf(symbol: ts.Symbol | undefined) {
    const declaration = symbol?.declarations?.length === 1 ? symbol.declarations[0] : undefined;
    const named = declaration !== undefined && ts.isImportSpecifier(declaration) ? declaration : undefined;
    const clause = named?.parent.parent ?? declaration;
    if (clause === undefined || !ts.isImportClause(clause)) return null;
    const statement = clause.parent;
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) return null;
    const modules = checker.getSymbolAtLocation(statement.moduleSpecifier)?.declarations?.filter(ts.isSourceFile);
    const module = modules?.length === 1 ? modules[0] : undefined;
    if (module === undefined || !scanned.has(module.fileName) || failed.has(module.fileName)) return null;
    return {
      source: location(root, statement),
      moduleFile: repoRelative(root, module.fileName) ?? module.fileName,
      moduleSpecifier: statement.moduleSpecifier.text,
      importedName: named === undefined ? "default" : (named.propertyName ?? named.name).text,
      localName: (named?.name ?? clause.name)?.text ?? null,
    };
  }
  const aliasPaths = new Map<ts.Symbol, readonly Location[]>();
  function aliasPath(node: ts.Node) {
    const start = directSymbol(node);
    if (start === undefined || !(start.flags & ts.SymbolFlags.Alias)) return [];
    const cached = aliasPaths.get(start);
    if (cached !== undefined) return cached;
    const path: Location[] = [];
    const visited = new Set<ts.Symbol>();
    let cursor: ts.Symbol | undefined = start;
    while (cursor !== undefined && cursor.flags & ts.SymbolFlags.Alias && !visited.has(cursor)) {
      visited.add(cursor);
      for (const declaration of cursor.declarations ?? []) {
        const file = declaration.getSourceFile();
        if (scanned.has(file.fileName) && !failed.has(file.fileName)) path.push(location(root, declaration));
      }
      cursor = checker.getImmediateAliasedSymbol(cursor);
    }
    aliasPaths.set(start, path);
    return path;
  }
  function observation(decl: ts.Declaration, name?: ts.Node): Declaration | null {
    const source = decl.getSourceFile();
    if (!scanned.has(source.fileName) || failed.has(source.fileName)) return null;
    const at = location(root, name ?? decl);
    const text = source.text.slice(decl.getStart(source), decl.getEnd());
    return { ...at, symbolId: `${at.file}:${at.offset}`, name: name?.getText(source) ?? "default",
      kind: kindOf(decl), signature: text.split("\n", 1)[0] ?? "" };
  }
  const declarations: { declaration: Declaration; symbol: ts.Symbol; topLevelFunction: "named_export" | "local" | null }[] = [];
  const aliasSyntax: ts.Identifier[] = [];
  const references = new Map<string, Reference[]>();
  const calls = new Map<string, CallObservation[]>();
  const callTargets: { source: Location; target: Declaration; caller: Declaration | null;
    directImport: ReturnType<typeof directImportOf> }[] = [];
  const declarationSyntax = new Set<ts.Node>();
  const declarationsByNode = new Map<ts.Node, Declaration>();
  for (const source of sources) {
    if (failed.has(source.fileName)) continue;
    const exports = checker.getSymbolAtLocation(source)?.exports;
    function declare(node: ts.Node) {
      if ((ts.isImportClause(node) || ts.isImportSpecifier(node) || ts.isImportEqualsDeclaration(node)
        || ts.isNamespaceImport(node) || ts.isExportSpecifier(node)) && node.name !== undefined && ts.isIdentifier(node.name)) {
        aliasSyntax.push(node.name);
      }
      const name = declarationName(node);
      if (name !== undefined && isSourceName(name)) {
        declarationSyntax.add(name);
        const decl = node as ts.Declaration;
        const observationEntry = observation(decl, name);
        const symbol = symbolOf(name);
        if (observationEntry !== null) {
          declarationsByNode.set(node, observationEntry);
          if (symbol !== undefined) {
            const topLevelFunction = ts.isFunctionDeclaration(node) && node.parent === source && node.body !== undefined
              && ts.isIdentifier(name)
              ? (valueSymbol(exports?.get(name.escapedText))?.declarations?.includes(decl) ? "named_export" : "local")
              : null;
            declarations.push({ declaration: observationEntry, symbol, topLevelFunction });
          }
        }
      } else if (ts.isFunctionDeclaration(node) && node.name === undefined) {
        const symbol = exports?.get(ts.InternalSymbolName.Default);
        const observationEntry = observation(node);
        if (symbol !== undefined && observationEntry !== null && symbol.declarations?.includes(node)) {
          declarationsByNode.set(node, observationEntry);
          declarations.push({ declaration: observationEntry, symbol, topLevelFunction: null });
        }
      }
      ts.forEachChild(node, declare);
    }
    declare(source);
  }
  const aliases = aliasSyntax.flatMap(name => {
    const file = name.getSourceFile().fileName;
    if (!owns(file) || dynamicSources.has(file)) return [];
    const symbol = symbolOf(name);
    const declaration = symbol?.valueDeclaration ?? symbol?.declarations?.[0];
    const target = declaration === undefined ? undefined : declarationsByNode.get(declaration);
    return symbol === undefined || target === undefined ? []
      : [{ name: name.text, source: location(root, name), target, aliasPath: aliasPath(name) }];
  });
  const reassigned = new Set<ts.Symbol>();
  const capturedWrites: Location[] = [];
  for (const source of sources) {
    if (failed.has(source.fileName) || !owns(source.fileName)) continue;
    function collectWrites(node: ts.Node) {
      if (ts.isIdentifier(node) && !declarationSyntax.has(node)) {
        const role = accessRole(node);
        if (role === "write" || role === "read_write") {
          const symbol = symbolOf(node);
          if (symbol !== undefined) {
            reassigned.add(symbol);
            const declaration = symbol.valueDeclaration;
            if (declaration !== undefined && executionScope(node) !== executionScope(declaration)) {
              capturedWrites.push(location(root, node));
            }
          }
        }
      }
      ts.forEachChild(node, collectWrites);
    }
    collectWrites(source);
  }
  for (const source of sources) {
    if (failed.has(source.fileName) || !owns(source.fileName)) continue;
    function visit(node: ts.Node, current: Declaration | null) {
      if (ts.isFunctionLike(node)) {
        let owner: ts.Node = node.parent;
        while (ts.isParenthesizedExpression(owner) || ts.isAsExpression(owner) || ts.isTypeAssertionExpression(owner)
          || ts.isNonNullExpression(owner) || ts.isSatisfiesExpression(owner)) owner = owner.parent;
        const variable = ts.isVariableDeclaration(owner) && owner.initializer !== undefined
          && targetExpression(owner.initializer) === node ? declarationsByNode.get(owner) : undefined;
        current = variable ?? declarationsByNode.get(node)
          ?? null;
      }
      if (!dynamicSources.has(source.fileName) && isSourceName(node) && !declarationSyntax.has(node) && !ts.isImportDeclaration(node.parent)
        && !ts.isExportDeclaration(node.parent) && !ts.isImportSpecifier(node.parent)
        && !ts.isExportSpecifier(node.parent) && !ts.isImportClause(node.parent)
        && !ts.isNamespaceImport(node.parent)
        && (ts.isIdentifier(node) || (ts.isElementAccessExpression(node.parent) && node.parent.argumentExpression === node))) {
        const symbol = symbolOf(node);
        const target = symbol?.valueDeclaration ?? symbol?.declarations?.[0];
        const targetRecord = target === undefined ? null : declarationsByNode.get(target) ?? null;
        if (symbol !== undefined && targetRecord !== null) {
          const record: Reference = {
            ...location(root, node), role: accessRole(node), enclosingSymbol: current?.name ?? null,
            judgment: "known", evidence: { target: targetRecord, basis: "compiler_symbol", aliasPath: aliasPath(node) },
          };
          const rows = references.get(targetRecord.symbolId) ?? [];
          rows.push(record);
          references.set(targetRecord.symbolId, rows);
        }
      }
      if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
        const expr = targetExpression(node.expression);
        let selected: ts.Node | undefined;
        if (ts.isCallExpression(node) && !node.questionDotToken && ts.isIdentifier(expr)) selected = expr;
        if (ts.isCallExpression(node) && !node.questionDotToken && ts.isPropertyAccessExpression(expr) && !expr.questionDotToken
          && ts.isIdentifier(expr.expression)
          && checker.getSymbolAtLocation(expr.expression)?.declarations?.some(ts.isNamespaceImport)) selected = expr.name;
        const direct = selected === undefined ? undefined : directSymbol(selected);
        const bound = valueSymbol(direct);
        const resolvedCallable = bound === undefined || reassigned.has(bound) || dynamicSources.has(source.fileName)
          ? undefined : staticCallableDeclaration(bound);
        const verified = resolvedCallable !== undefined && owns(resolvedCallable.getSourceFile().fileName)
          && !dynamicSources.has(resolvedCallable.getSourceFile().fileName);
        const target = !verified ? null : declarationsByNode.get(resolvedCallable) ?? null;
        const at = location(root, node);
        if (target !== null && resolvedCallable !== undefined && hasPositionalParameters(resolvedCallable)
          && ts.isCallExpression(node) && node.arguments.every(arg => !ts.isSpreadElement(arg))) {
          const owner = executionScope(node);
          const caller = ts.isFunctionDeclaration(owner) && owner.parent === source && owner.body !== undefined
            && at.offset >= owner.body.getStart(source) && at.endOffset <= owner.body.getEnd() ? current : null;
          callTargets.push({ source: at, target, caller, directImport: directImportOf(direct) });
        }
        if (current !== null) {
          const rows = calls.get(current.symbolId) ?? [];
          rows.push({
            caller: current.name, callerFile: current.file, callerDeclarationId: current.symbolId,
            callee: target?.name ?? node.expression.getText(source), calleeFile: target?.file ?? null,
            line: at.line, col: at.col, callSiteRef: `call:${at.file}@${at.line}:${at.col}`,
            judgment: target === null ? "unknown" : "known",
            evidence: { source: at, target, aliasPath: selected === undefined ? [] : aliasPath(selected),
              basis: target === null ? "runtime_dispatch_or_unresolved" : "compiler_static_binding" },
          });
          calls.set(current.symbolId, rows);
        }
      }
      ts.forEachChild(node, child => visit(child, current));
    }
    visit(source, null);
  }
  const trace = {
    backend: "typescript_compiler",
    dynamicScopes: [...dynamicSources.values()],
    capturedWrites,
    reads: [
      ...sources.filter(source => !failed.has(source.fileName)).map(source => ({
        file: repoRelative(root, source.fileName), outcome: "read",
      })),
      ...[...failed].map(([file, diagnostics]) => ({ file: repoRelative(root, file), outcome: "failed", diagnostics })),
    ],
  };
  const parsedSources = new Map(sources.flatMap(source => {
    const file = repoRelative(root, source.fileName);
    return file === null || !owns(source.fileName) ? [] : [[file, source] as const];
  }));
  const dependencies = tsjsDependencies(root, [...parsedSources.keys()], view, { parsedSources, compilerOptions: options }).edges;
  const symbols = declarations.map(({ declaration, symbol, topLevelFunction }) => {
    const canonical = symbol.valueDeclaration ?? symbol.declarations?.[0];
    return { declaration, topLevelFunction, referenceKey: canonical === undefined ? declaration.symbolId
      : declarationsByNode.get(canonical)?.symbolId ?? declaration.symbolId };
  });
  return { declarations: symbols, aliases, references, calls, callTargets, trace, dependencies, deferred: [...deferred] };
}

export function indexTsJsCode(input: TsJsIndexInput) {
  const { root, files, view, tsconfig } = input;
  const groups = new Map<string | null, string[]>();
  for (const file of files) {
    const config = configPathFor(root, view, resolve(root, file), tsconfig);
    const members = groups.get(config) ?? [];
    members.push(file);
    groups.set(config, members);
  }
  const indexes = [...groups].map(([config, members]) => indexProject({ ...input, files: members }, config));
  const references = new Map<string, Reference[]>();
  const calls = new Map<string, CallObservation[]>();
  const reads = new Map<string | null, (typeof indexes[number]["trace"]["reads"])[number]>();
  for (const index of indexes) {
    for (const [id, rows] of index.references) references.set(id, [...(references.get(id) ?? []), ...rows]);
    for (const [id, rows] of index.calls) calls.set(id, [...(calls.get(id) ?? []), ...rows]);
    for (const receipt of index.trace.reads) {
      if (reads.get(receipt.file)?.outcome !== "failed") reads.set(receipt.file, receipt);
    }
  }
  return {
    declarations: [...new Map(indexes.flatMap(index => index.declarations.map(row => [row.declaration.symbolId, row] as const))).values()],
    aliases: indexes.flatMap(index => index.aliases), references, calls,
    callTargets: indexes.flatMap(index => index.callTargets),
    dependencies: indexes.flatMap(index => index.dependencies),
    trace: {
      backend: "typescript_compiler", reads: [...reads.values()],
      dynamicScopes: indexes.flatMap(index => index.trace.dynamicScopes),
      capturedWrites: indexes.flatMap(index => index.trace.capturedWrites),
      projectContexts: [...groups].map(([config, members]) => ({ config: config === null ? null : repoRelative(root, config), roots: members })),
      deferredProjectFiles: [...new Set(indexes.flatMap(index => index.deferred))],
    },
  };
}

const sourceDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function sourceIoDiagnostic(error: unknown): string | null {
  if (!(error instanceof Error)) return null;
  const { code, syscall } = error as NodeJS.ErrnoException;
  return typeof code === "string" && typeof syscall === "string" ? error.message : null;
}

function relationSourceView(root: string): { view: TsJsSourceView; failures: ReadonlyMap<string, string> } {
  const canonicalRoot = realpathSync(root);
  const texts = new Map<string, string | undefined>();
  const failures = new Map<string, string>();
  function contained(file: string) {
    return existsSync(file) && repoRelative(canonicalRoot, realpathSync(file)) !== null;
  }
  const view: TsJsSourceView = {
    fileExists: file => contained(file) && lstatSync(file).isFile(),
    readFile(file) {
      if (texts.has(file)) return texts.get(file);
      let text: string | undefined;
      const relativeFile = repoRelative(root, file);
      if (relativeFile !== null) {
        try {
          if (contained(file) && realpathSync(file) === resolve(canonicalRoot, relativeFile)) {
            text = sourceDecoder.decode(readFileSync(file));
          }
        } catch (error) {
          const diagnostic = error instanceof TypeError ? error.message : sourceIoDiagnostic(error);
          if (diagnostic === null) throw error;
          failures.set(relativeFile, diagnostic);
        }
      }
      texts.set(file, text);
      return text;
    },
    directoryExists: dir => contained(dir) && lstatSync(dir).isDirectory(),
    getDirectories: dir => contained(dir) && lstatSync(dir).isDirectory()
      ? readdirSync(dir, { withFileTypes: true }).filter(child => child.isDirectory()).map(child => child.name) : [],
    realpath: file => contained(file) ? realpathSync(file) : file,
  };
  return { view, failures };
}

function sourceOffsets(text: string | undefined, span: TsJsSpan | null | undefined) {
  return text === undefined || span == null ? null : tsJsCodePointOffsets(text, span);
}

function matchesSpan(location: Location | null, file: string, offsets: ReturnType<typeof sourceOffsets>) {
  return offsets !== null && location?.file === file
    && location.offset === offsets.offset && location.endOffset === offsets.endOffset;
}

function matchesDirectImport(
  directImport: ReturnType<typeof indexTsJsCode>["callTargets"][number]["directImport"],
  observation: TsJsLexicalProducerSourceBinding["rawObservation"], text: string | undefined,
) {
  const ref = /^import:(.+)@([1-9]\d*):([1-9]\d*)-([1-9]\d*):([1-9]\d*)$/.exec(observation.importDeclarationRef ?? "");
  if (directImport === null || ref === null || ref[1] !== observation.callerFile) return false;
  const [, file, startLine, startCol, endLine, endCol] = ref;
  const offsets = sourceOffsets(text, { startLine: Number(startLine), startCol: Number(startCol),
    endLine: Number(endLine), endCol: Number(endCol) });
  return matchesSpan(directImport.source, file!, offsets)
    && directImport.moduleFile === observation.sourceModuleFile
    && directImport.moduleSpecifier === observation.moduleSpecifierRaw
    && directImport.importedName === observation.sourceName && directImport.localName === observation.targetName;
}

/** Check a model's terminal call decision against independent compiler evidence. */
export function confirmTsJsModelRelation(input: {
  root: string;
  coveredFiles: readonly string[];
  callerFile: string;
  targetFile: string;
  symbol: string;
  observed?: TsJsLexicalProducerSourceBinding;
  judgement: boolean;
  allowLocal?: boolean;
  callerDeclarationRef?: string;
}) {
  const { root, coveredFiles, callerFile, targetFile, symbol, observed, judgement } = input;
  let sourceView: ReturnType<typeof relationSourceView>;
  let index: ReturnType<typeof indexTsJsCode>;
  try {
    sourceView = relationSourceView(root);
    index = indexTsJsCode({ root, files: coveredFiles, requireValueEvidenceFor: callerFile, view: sourceView.view });
  } catch (error) {
    const diagnostic = error instanceof CompilerConfigError ? error.message : sourceIoDiagnostic(error);
    if (diagnostic === null) throw error;
    return { backend: "typescript_compiler", reads: [], source: null, caller: null, directImport: null,
      target: null, requestedTarget: null, reason: "compiler_confirmation_failed" as const, diagnostic };
  }
  const { view, failures } = sourceView;
  const callerText = index.trace.reads.some(read => read.file === callerFile && read.outcome === "read")
    ? view.readFile(resolve(root, callerFile)) : undefined;
  const callOffsets = sourceOffsets(callerText, observed?.rawObservation.calleeSpan);
  const calls = index.callTargets.filter(({ source }) => matchesSpan(source, callerFile, callOffsets));
  const call = calls.length === 1 ? calls[0] : undefined;
  const target = call?.target ?? null;
  const caller = call?.caller ?? null;
  const callerMatches = input.callerDeclarationRef === undefined || (caller !== null
    && input.callerDeclarationRef === `decl:${caller.file}#top:${caller.name}`
    && index.declarations.some(row => row.topLevelFunction !== null && row.declaration.symbolId === caller.symbolId));
  const requested = index.declarations.filter(({ declaration, topLevelFunction }) =>
    (topLevelFunction === "named_export" || (topLevelFunction === "local" && input.allowLocal === true
      && resolve(root, callerFile) === resolve(root, targetFile)))
    && resolve(root, declaration.file) === resolve(root, targetFile) && declaration.name === symbol);
  const requestedTarget = requested.length === 1 ? requested[0]!.declaration : null;
  const observedSymbol = observed?.sourceSymbols.length === 1 ? observed.sourceSymbols[0] : undefined;
  const observedTargetMatches = observedSymbol !== undefined && target?.file === observedSymbol.file && matchesSpan(target, observedSymbol.file,
    sourceOffsets(view.readFile(resolve(root, observedSymbol.file)), observedSymbol.nameSpan));
  const verifyImport = observed?.rawObservation.bindingKind === "import";
  const reads = index.trace.reads.map(read => {
    const failure = read.file === null ? undefined : failures.get(read.file);
    return failure === undefined ? read : { file: read.file, outcome: "failed", diagnostics: [failure] };
  });
  const fileUnreadable = index.trace.reads.some(read => read.outcome === "failed" && "diagnostics" in read
    && Array.isArray(read.diagnostics) && read.diagnostics.includes("SOURCE_UNREADABLE"));
  const reason = fileUnreadable ? "compiler_confirmation_failed"
    : target === null ? "call_span_unconfirmed" : !callerMatches ? "caller_declaration_unconfirmed"
    : requestedTarget === null ? "requested_declaration_unconfirmed"
    : verifyImport && !matchesDirectImport(call?.directImport ?? null, observed.rawObservation, callerText) ? "observed_import_unconfirmed"
    : verifyImport && !observedTargetMatches ? "observed_declaration_unconfirmed"
    : (target.symbolId === requestedTarget.symbolId) !== judgement ? "model_disagrees" : null;
  return { backend: index.trace.backend, reads,
    source: call?.source ?? null, caller, directImport: call?.directImport ?? null, target, requestedTarget, reason };
}
