import { dirname, join, relative, resolve } from "node:path";
import { isBuiltin } from "node:module";
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import ts from "typescript";
import { isDeepStrictEqual } from "node:util";
import { isTypeScriptSourceName, type TsJsSpan } from "../../filters/tsjs-symbol-table-policy.js";
import type { TsJsLexicalProducerSourceBinding } from "../../training/unified-step-context-builder.js";
import { readConfinedSource, repoRelative } from "./source-path.js";
import { tsJsCodePointOffsets, type TsJsLocalCallObservation } from "./tsjs-symbol-table-adapter.js";
import { namedAliasDraft, type TsJsAliasHop } from "./tsjs-named-alias-syntax.js";

export const tsjsFilePattern = /\.(?:[cm]?[jt]s|[jt]sx)$/i;

export type TsJsSourceView = Pick<ts.ModuleResolutionHost, "fileExists" | "readFile" | "directoryExists" | "getDirectories" | "realpath">;

class CompilerConfigError extends Error {}

function compilerConfig(view: TsJsSourceView, file: string, standalone = false) {
  const config = ts.readConfigFile(file, view.readFile);
  if (config.error) throw new CompilerConfigError(ts.flattenDiagnosticMessageText(config.error.messageText, "\n"));
  if (standalone && (config.config?.extends !== undefined || config.config?.references !== undefined)) {
    throw new CompilerConfigError("mixed calls require a standalone compiler configuration");
  }
  const parsed = ts.parseJsonConfigFileContent(config.config, {
    useCaseSensitiveFileNames: ts.sys.useCaseSensitiveFileNames,
    fileExists: view.fileExists,
    readFile: view.readFile,
    readDirectory: () => [],
  }, dirname(file), undefined, file);
  const errors = parsed.errors.filter(diagnostic => diagnostic.code !== 18003);
  if (errors.length) throw new CompilerConfigError(errors.map(error => ts.flattenDiagnosticMessageText(error.messageText, "\n")).join("\n"));
  return parsed;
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
    : compilerConfig(view, config).options;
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

function expressionInsideWrapper(node: ts.Node): ts.Expression | null {
  return ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node)
    || ts.isTypeAssertionExpression(node) || ts.isSatisfiesExpression(node) ? node.expression : null;
}

function targetExpression(node: ts.Expression): ts.Expression {
  for (let inner = expressionInsideWrapper(node); inner !== null; inner = expressionInsideWrapper(node)) node = inner;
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
  while (expressionInsideWrapper(expression.parent) === expression) expression = expression.parent;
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
    if (expressionInsideWrapper(owner) === pattern) {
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

export function dynamicScope(file: ts.SourceFile): ts.Node | undefined {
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
  mixedProjectOptions?: ts.CompilerOptions;
  localCallWithIsolatedDiagnostics?: TsJsLocalCallObservation;
  requireWorkspaceProgramEvidence?: boolean;
};

function diagnosticReceipt(root: string, diagnostic: ts.DiagnosticRelatedInformation) {
  const { file, start, length } = diagnostic;
  const first = file === undefined || start === undefined ? undefined : file.getLineAndCharacterOfPosition(start);
  const end = file === undefined || start === undefined || length === undefined
    ? undefined : file.getLineAndCharacterOfPosition(start + length);
  return {
    code: diagnostic.code,
    message: ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"),
    file: file === undefined ? null : repoRelative(root, file.fileName),
    line: first === undefined ? null : first.line + 1, col: first === undefined ? null : first.character + 1,
    endLine: end === undefined ? null : end.line + 1, endCol: end === undefined ? null : end.character + 1,
  };
}

function valueSymbolAt(checker: ts.TypeChecker, node: ts.Node) {
  return ts.isShorthandPropertyAssignment(node.parent) && node.parent.name === node
    ? checker.getShorthandAssignmentValueSymbol(node.parent) : checker.getSymbolAtLocation(node);
}

function independentLocalBinding(
  root: string, source: ts.SourceFile, checker: ts.TypeChecker, call: TsJsLocalCallObservation, errors: readonly ts.Diagnostic[],
) {
  if (!ts.isExternalModule(source) || dynamicScope(source) !== undefined) return null;
  const spanMatches = (node: ts.Node, span: TsJsSpan) => {
    const offset = sourceOffsets(source.text, span);
    return offset !== null && node.getStart(source) === offset.offset && node.getEnd() === offset.endOffset;
  };
  const siblings = source.statements.filter(ts.isFunctionDeclaration);
  const caller = siblings.find(node => spanMatches(node, call.callerSpan));
  const target = siblings.find(node => spanMatches(node, call.declarationSpan));
  if (!caller?.body || !caller.name || !target?.body || !target.name || !spanMatches(target.name, call.nameSpan)) return null;
  const callerSymbol = checker.getSymbolAtLocation(caller.name);
  const targetSymbol = checker.getSymbolAtLocation(target.name);
  if (callerSymbol?.declarations?.length !== 1 || callerSymbol.declarations[0] !== caller
    || targetSymbol?.declarations?.length !== 1 || targetSymbol.declarations[0] !== target) return null;

  const invocation = ts.forEachChild(caller.body, function find(node): ts.CallExpression | undefined {
    if (ts.isCallExpression(node) && spanMatches(node, call.callSpan)) return node;
    return ts.forEachChild(node, find);
  });
  if (invocation === undefined || invocation.questionDotToken || !ts.isIdentifier(invocation.expression)
    || invocation.arguments.length !== 0) return null;
  const signature = checker.getResolvedSignature(invocation)?.declaration;
  if (checker.getSymbolAtLocation(invocation.expression) !== targetSymbol || signature !== target) return null;

  const independentSiblings = new Map<ts.Symbol, ts.Block>();
  for (const node of siblings) {
    if (node === caller || node === target || node.name === undefined || node.body === undefined) continue;
    const sibling = checker.getSymbolAtLocation(node.name);
    if (sibling?.declarations?.length === 1 && sibling.declarations[0] === node) independentSiblings.set(sibling, node.body);
  }
  for (const statement of source.statements) {
    const owner = ts.isFunctionDeclaration(statement) && statement.name !== undefined
      ? checker.getSymbolAtLocation(statement.name) : undefined;
    function removeDependencies(node: ts.Node, includeDocs: boolean): void {
      if (ts.isIdentifier(node)) {
        const symbol = valueSymbolAt(checker, node);
        if (symbol !== undefined && symbol !== owner) independentSiblings.delete(symbol);
        if (owner !== undefined && (symbol === callerSymbol || symbol === targetSymbol)) independentSiblings.delete(owner);
      }
      ts.forEachChild(node, child => removeDependencies(child, includeDocs));
      if (includeDocs) {
        for (const comment of ts.getJSDocCommentsAndTags(node)) {
          if (comment.parent === node) removeDependencies(comment, false);
        }
      }
    }
    removeDependencies(statement, true);
  }
  const independentBodies = [...independentSiblings.values()];
  const isolated = errors.every(function insideIndependentBody(error): boolean {
    const { start, length } = error;
    return error.file === source && start !== undefined && length !== undefined && length > 0
      && independentBodies.some(body => body.getStart(source) < start && start + length < body.getEnd())
      && (error.relatedInformation?.every(insideIndependentBody) ?? true);
  });
  if (!isolated) return null;
  return {
    symbolDeclaration: location(root, targetSymbol.declarations[0]),
    signatureDeclaration: location(root, signature),
    diagnostics: errors.map(error => ({ ...diagnosticReceipt(root, error),
      related: (error.relatedInformation ?? []).map(item => diagnosticReceipt(root, item)) })),
  };
}

function indexProject(input: TsJsIndexInput, config: string | null) {
  const { root, files, view } = input;
  const options: ts.CompilerOptions = input.mixedProjectOptions ?? {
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
  if (input.mixedProjectOptions !== undefined || input.requireWorkspaceProgramEvidence === true) {
    const errors = [...program.getOptionsDiagnostics(),
      ...(input.requireWorkspaceProgramEvidence ? program.getGlobalDiagnostics() : [])]
      .filter(error => error.category === ts.DiagnosticCategory.Error);
    if (errors.length) throw new CompilerConfigError(errors.map(error =>
      `TS${error.code}: ${ts.flattenDiagnosticMessageText(error.messageText, "\n")}`).join("\n"));
  }
  const checker = program.getTypeChecker();
  const dynamicSources = new Map<string, Location>();
  const isolatedDiagnostics = new Map<string, {
    messages: readonly string[];
    binding: NonNullable<ReturnType<typeof independentLocalBinding>>;
  }>();
  const libraryProgram = program as ts.Program & {
    getLibFileFromReference?(reference: ts.FileReference): ts.SourceFile | undefined;
  };
  const sources = program.getSourceFiles().filter(source => {
    const file = repoRelative(root, source.fileName);
    return file !== null && !file.split("/").includes("node_modules");
  });
  for (const source of sources) {
    const errors = parseDiagnostics(source);
    if (input.mixedProjectOptions !== undefined || input.requireWorkspaceProgramEvidence === true) {
      for (const error of program.getSyntacticDiagnostics(source)) {
        const diagnostic = `TS${error.code}: ${ts.flattenDiagnosticMessageText(error.messageText, "\n")}`;
        if (!errors.includes(diagnostic)) errors.push(diagnostic);
      }
      if (input.mixedProjectOptions !== undefined && repoRelative(root, source.fileName) === input.requireValueEvidenceFor
        && (source.typeReferenceDirectives.length > 0
          || source.referencedFiles.some(reference => !sourceReadSet!.has(resolve(dirname(source.fileName), reference.fileName)))
          || source.libReferenceDirectives.some(reference => {
            const library = libraryProgram.getLibFileFromReference?.(reference);
            return library === undefined || !program.isSourceFileDefaultLibrary(library);
          }))) {
        errors.push("mixed call caller has reference directives outside its admitted source pair");
      }
    }
    if (errors.length === 0 && input.requireValueEvidenceFor !== undefined
      && repoRelative(root, source.fileName) === input.requireValueEvidenceFor) {
      const semanticErrors = program.getSemanticDiagnostics(source).filter(error => error.category === ts.DiagnosticCategory.Error);
      const diagnostics = semanticErrors.map(error => `TS${error.code}: ${ts.flattenDiagnosticMessageText(error.messageText, "\n")}`);
      const local = input.localCallWithIsolatedDiagnostics;
      const programErrors = semanticErrors.length === 0 || local === undefined ? []
        : [...program.getOptionsDiagnostics(), ...program.getGlobalDiagnostics(), ...program.getSyntacticDiagnostics(source)]
          .filter(error => error.category === ts.DiagnosticCategory.Error);
      const binding = semanticErrors.length > 0 && local !== undefined && programErrors.length === 0
        ? independentLocalBinding(root, source, checker, local, semanticErrors) : null;
      if (binding !== null) {
        isolatedDiagnostics.set(source.fileName, { messages: diagnostics, binding });
      } else {
        errors.push(...diagnostics, ...programErrors.map(error => `TS${error.code}: ${ts.flattenDiagnosticMessageText(error.messageText, "\n")}`));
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
    return valueSymbolAt(checker, node);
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
    directImport: ReturnType<typeof directImportOf>; callerSpan: Location | null; targetSpan: Location }[] = [];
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
          callTargets.push({ source: at, target, caller, directImport: directImportOf(direct),
            callerSpan: caller === null ? null : location(root, owner), targetSpan: location(root, resolvedCallable) });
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
      ...sources.filter(source => !failed.has(source.fileName)).map(source => {
        const isolated = isolatedDiagnostics.get(source.fileName);
        return {
          file: repoRelative(root, source.fileName), outcome: "read",
          ...(isolated === undefined ? {} : { diagnostics: isolated.messages, isolatedLocalBinding: isolated.binding }),
        };
      }),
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

type WorkspaceLink = { caller: string; packageName: string; logical: string; physical: string };

export interface TsJsRelationConfiguration {
  texts: Map<string, string>;
  presence: Map<string, boolean>;
  workspaceLinks?: Map<string, WorkspaceLink>;
}

function observedWorkspaceLink(root: string, caller: string, packageName: string): WorkspaceLink | null {
  const links: string[] = [];
  for (let dir = dirname(resolve(root, caller)); repoRelative(root, dir) !== null; dir = dirname(dir)) {
    const logical = join(dir, "node_modules", packageName);
    const parent = dirname(logical);
    if (existsSync(parent) && realpathSync(parent) !== parent) {
      throw new CompilerConfigError("workspace package ancestor is not a physical directory");
    }
    if (lstatSync(logical, { throwIfNoEntry: false }) !== undefined) links.push(logical);
    if (dir === root) break;
  }
  if (links.length > 1) throw new CompilerConfigError("workspace package has more than one visible entry");
  const logical = links[0];
  if (logical === undefined || !lstatSync(logical).isSymbolicLink()) return null;
  const physical = realpathSync(logical);
  if (repoRelative(root, physical) === null || !lstatSync(physical).isDirectory()) return null;
  return { caller, packageName, logical, physical };
}

function relationSourceView(
  root: string, scopes?: readonly string[],
  configuration?: TsJsRelationConfiguration,
): { view: TsJsSourceView; failures: ReadonlyMap<string, string> } {
  const canonicalRoot = realpathSync(root);
  const texts = new Map<string, string | undefined>();
  const failures = new Map<string, string>();
  const scopeRoots = scopes?.map(scope => resolve(canonicalRoot, scope));
  const permitted = (file: string) => scopeRoots === undefined || scopeRoots.some(scope => repoRelative(scope, file) !== null);
  const workspaceLinks = [...(configuration?.workspaceLinks?.values() ?? [])];
  for (const link of workspaceLinks) {
    const current = observedWorkspaceLink(canonicalRoot, link.caller, link.packageName);
    if (current?.logical !== link.logical || current.physical !== link.physical) {
      throw new CompilerConfigError("workspace package link changed during traversal");
    }
  }
  function compilerPath(file: string) {
    for (const link of workspaceLinks) {
      const relativeFile = repoRelative(link.logical, file);
      if (relativeFile !== null) return resolve(link.physical, relativeFile);
    }
    return file;
  }
  function contained(file: string) {
    const relativeFile = repoRelative(root, file) ?? repoRelative(canonicalRoot, file);
    if (relativeFile === null) return false;
    const configName = /(?:^|[/\\])(?:tsconfig|jsconfig|package)\.json$/.test(relativeFile);
    const metadataEntry = configName ? lstatSync(file, { throwIfNoEntry: false }) : undefined;
    const present = configName ? metadataEntry !== undefined : existsSync(file);
    if (configuration !== undefined && configName) {
      const previous = configuration.presence.get(relativeFile);
      if (previous !== undefined && previous !== present) {
        throw new CompilerConfigError(`compiler configuration presence changed during traversal: ${relativeFile}`);
      }
      configuration.presence.set(relativeFile, present);
    }
    if (!present) return false;
    if (metadataEntry !== undefined && !metadataEntry.isFile()) {
      throw new CompilerConfigError("compiler configuration is not a regular file: " + relativeFile);
    }
    if (!permitted(resolve(canonicalRoot, relativeFile))) {
      if (configName) {
        throw new CompilerConfigError(`compiler configuration lies outside the accepted source scope: ${relativeFile}`);
      }
      return false;
    }
    const physical = realpathSync(file);
    return repoRelative(canonicalRoot, physical) !== null && permitted(physical);
  }
  const view: TsJsSourceView = {
    fileExists(file) {
      const physical = compilerPath(file);
      return contained(physical) && lstatSync(physical).isFile();
    },
    readFile(file) {
      file = compilerPath(file);
      if (texts.has(file)) return texts.get(file);
      let text: string | undefined;
      const relativeFile = repoRelative(root, file);
      if (relativeFile !== null) {
        try {
          if (contained(file) && realpathSync(file) === resolve(canonicalRoot, relativeFile)) {
            text = sourceDecoder.decode(workspaceLinks.length === 0
              ? readFileSync(file) : readConfinedSource(canonicalRoot, relativeFile));
          }
        } catch (error) {
          const diagnostic = error instanceof TypeError ? error.message : sourceIoDiagnostic(error);
          if (diagnostic === null) throw error;
          failures.set(relativeFile, diagnostic);
        }
      }
      if (configuration !== undefined && relativeFile !== null && /\.json$/i.test(relativeFile)) {
        const previous = configuration.texts.get(relativeFile);
        if (previous !== undefined && previous !== text) {
          throw new CompilerConfigError(`compiler configuration changed during traversal: ${relativeFile}`);
        }
        if (text !== undefined) configuration.texts.set(relativeFile, text);
      }
      texts.set(file, text);
      return text;
    },
    directoryExists(dir) {
      // Module resolution visits parent directories before testing the scoped file.
      const absolute = compilerPath(resolve(dir));
      const scopeAncestor = repoRelative(canonicalRoot, absolute) !== null
        && (scopeRoots?.some(scope => repoRelative(absolute, scope) !== null)
          || workspaceLinks.some(link => repoRelative(absolute, link.logical) !== null));
      if (!scopeAncestor) return contained(absolute) && lstatSync(absolute).isDirectory();
      return lstatSync(absolute, { throwIfNoEntry: false })?.isDirectory() === true
        && realpathSync(absolute) === absolute;
    },
    getDirectories(dir) {
      const physical = compilerPath(dir);
      return contained(physical) && lstatSync(physical).isDirectory()
        ? readdirSync(physical, { withFileTypes: true }).filter(child => child.isDirectory()).map(child => child.name) : [];
    },
    realpath(file) {
      const physical = compilerPath(file);
      return contained(physical) ? realpathSync(physical) : file;
    },
  };
  if (configuration !== undefined) {
    for (const file of configuration.presence.keys()) contained(resolve(root, file));
    for (const file of configuration.texts.keys()) view.readFile(resolve(root, file));
  }
  return { view, failures };
}

/** Observe one explicit workspace export through the scoped compiler host before scoring. */
export function observeTsJsWorkspaceExport(input: {
  root: string;
  scopes: readonly string[];
  metadataFiles: readonly string[];
  files: ReadonlySet<string>;
  caller: string;
  specifier: string;
  configuration: TsJsRelationConfiguration;
}): { kind: "resolved"; file: string; link: string; manifest: string; config: string } | { kind: "unavailable"; reason: string } {
  const { scopes, metadataFiles, files, caller, specifier, configuration } = input;
  const missing = (reason: string) => ({ kind: "unavailable" as const, reason });
  const components = specifier.split("/");
  const packageLength = components[0]?.startsWith("@") ? 2 : 1;
  const packageSegment = (part: string) => /^[a-z0-9_][a-z0-9_.-]*$/i.test(part);
  if (components.length <= packageLength || !components.every((part, index) =>
    packageSegment(index === 0 && packageLength === 2 ? part.slice(1) : part))) {
    return missing("module_not_in_read_set");
  }
  const packageName = components.slice(0, packageLength).join("/");
  const subpath = "./" + components.slice(packageLength).join("/");
  try {
    const root = realpathSync(input.root);
    const link = observedWorkspaceLink(root, caller, packageName);
    if (link === null) return missing("workspace_package_link_unavailable");
    const manifest = join(link.physical, "package.json");
    const manifestRef = repoRelative(root, manifest);
    if (manifestRef === null || !metadataFiles.includes(manifestRef)) return missing("workspace_package_metadata_not_in_scope");
    const workspaceLinks = new Map(configuration.workspaceLinks);
    workspaceLinks.set(`${caller}\0${packageName}`, link);
    const pending = { texts: new Map(configuration.texts), presence: new Map(configuration.presence), workspaceLinks };
    const { view } = relationSourceView(root, scopes, pending);
    const metadata = view.readFile(manifest);
    if (metadata === undefined) return missing("workspace_package_metadata_unreadable");
    const pkg = JSON.parse(metadata);
    const entry = pkg?.exports?.[subpath];
    if (pkg?.name !== packageName || typeof entry !== "string" || !entry.startsWith("./")) {
      return missing("workspace_package_export_not_declared");
    }
    const callerPath = resolve(root, caller);
    const config = configPathFor(root, view, callerPath);
    if (config === null) return missing("workspace_package_compiler_config_unavailable");
    const options = optionsFor(view, config);
    if (options.preserveSymlinks) return missing("workspace_package_physical_identity_unavailable");
    if (options.baseUrl !== undefined || options.paths !== undefined || options.moduleSuffixes !== undefined) {
      return missing("workspace_package_compiler_resolution_override");
    }
    const resolved = ts.resolveModuleName(specifier, callerPath, options, view).resolvedModule?.resolvedFileName;
    if (resolved === undefined || resolved !== resolve(link.physical, entry)
      || repoRelative(link.physical, resolved) === null) return missing("module_not_in_read_set");
    const file = repoRelative(root, resolved);
    if (file === null || !files.has(file) || !isTypeScriptSourceName(file)) return missing("module_not_in_read_set");
    if (configPathFor(root, view, resolved) !== config) return missing("workspace_package_crosses_compiler_projects");
    configuration.texts = pending.texts;
    configuration.presence = pending.presence;
    configuration.workspaceLinks = pending.workspaceLinks;
    return { kind: "resolved", file, link: relative(root, link.logical), manifest: manifestRef, config: relative(root, config) };
  } catch (error) {
    const diagnostic = error instanceof CompilerConfigError || error instanceof SyntaxError ? error.message : sourceIoDiagnostic(error);
    if (diagnostic === null) throw error;
    return missing(diagnostic);
  }
}

export function checkTsJsRelationConfiguration(
  root: string, scopes: readonly string[], configuration: TsJsRelationConfiguration,
  sources?: ReadonlyMap<string, string>,
): string | null {
  try {
    const { view } = relationSourceView(root, scopes, configuration);
    for (const [file, expected] of sources ?? []) {
      if (view.readFile(resolve(root, file)) !== expected) return `workspace package source changed: ${file}`;
    }
    return null;
  } catch (error) {
    const reason = error instanceof CompilerConfigError ? error.message : sourceIoDiagnostic(error);
    if (reason === null) throw error;
    return reason;
  }
}

/** Bind the compiler's authorized ancestor metadata before a composed request reads source. */
export function captureTsJsRelationConfiguration(
  root: string, scopes: readonly string[], file: string,
  configuration: { texts: Map<string, string>; presence: Map<string, boolean> },
): string | null {
  try {
    const { view, failures } = relationSourceView(root, scopes, configuration);
    const source = resolve(root, file);
    optionsFor(view, configPathFor(root, view, source));
    for (let dir = dirname(source); ; dir = dirname(dir)) {
      const metadata = join(dir, "package.json");
      if (view.fileExists(metadata)) view.readFile(metadata);
      if (dir === root) break;
    }
    return failures.values().next().value ?? null;
  } catch (error) {
    const reason = error instanceof CompilerConfigError ? error.message : sourceIoDiagnostic(error);
    if (reason === null) throw error;
    return reason;
  }
}

function inspectMixedCallProject(root: string, view: TsJsSourceView, callerFile: string, targetFile: string) {
  const caller = resolve(root, callerFile);
  const target = resolve(root, targetFile);
  const path = configPathFor(root, view, caller);
  if (path === null || configPathFor(root, view, target) !== path) {
    throw new CompilerConfigError("mixed calls require one observed compiler config for both files");
  }
  const config = compilerConfig(view, path, true);
  const { module, moduleResolution, allowJs, allowImportingTsExtensions, noEmit } = config.options;
  const jsCaller = /\.[cm]?jsx?$/.test(callerFile);
  if (!Array.isArray(config.raw?.files) || !config.fileNames.includes(caller) || !config.fileNames.includes(target)
    || module !== ts.ModuleKind.NodeNext || moduleResolution !== ts.ModuleResolutionKind.NodeNext || !allowJs
    || (jsCaller && (!allowImportingTsExtensions || !noEmit))) {
    throw new CompilerConfigError("mixed call pair is outside the observed NodeNext project contract");
  }
  return { path, options: config.options, receipt: { config: repoRelative(root, path), caller: callerFile, target: targetFile,
    allowJs: true, explicitFiles: true, module: "NodeNext",
    ...(jsCaller ? { allowImportingTsExtensions: true, noEmit: true } : {}) } };
}

function sourceOffsets(text: string | undefined, span: TsJsSpan | null | undefined) {
  return text === undefined || span == null ? null : tsJsCodePointOffsets(text, span);
}

function matchesSpan(location: Location | null, file: string, offsets: ReturnType<typeof sourceOffsets>) {
  return offsets !== null && location?.file === file
    && location.offset === offsets.offset && location.endOffset === offsets.endOffset;
}

export interface TsJsSymbolMetadata {
  readonly texts: Map<string, string>;
  readonly presence: Map<string, boolean>;
}

function symbolMetadataView(root: string, scopes: readonly string[], snapshot: TsJsSymbolMetadata, retainedAlias = false) {
  const { view: disk } = relationSourceView(root, scopes);
  const scopeRoots = scopes.map(scope => resolve(root, scope));
  function key(file: string) {
    const rel = repoRelative(root, file);
    if (rel === null || (!scopeRoots.some(scope => repoRelative(scope, file) !== null)
      && !(retainedAlias && snapshot.presence.get(rel) === false))) {
      throw new CompilerConfigError("symbol compiler metadata lookup is outside the accepted scope");
    }
    return rel;
  }
  function fileExists(file: string) {
    if (!/\.json$/i.test(file)) return false;
    const rel = key(file);
    let present: boolean;
    try {
      if (!lstatSync(file).isFile() || !disk.fileExists(file)) {
        throw new CompilerConfigError("symbol compiler metadata is not an admitted regular file");
      }
      present = true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
      present = false;
    }
    const earlier = snapshot.presence.get(rel);
    if (earlier !== undefined && earlier !== present) throw new CompilerConfigError(`symbol metadata presence changed: ${rel}`);
    snapshot.presence.set(rel, present);
    return present;
  }
  function readFile(file: string) {
    if (!fileExists(file)) return undefined;
    const rel = key(file);
    const data = disk.readFile(file);
    if (data === undefined) throw new CompilerConfigError("symbol compiler metadata could not be read");
    const earlier = snapshot.texts.get(rel);
    if (earlier !== undefined && earlier !== data) throw new CompilerConfigError(`symbol metadata content changed: ${rel}`);
    snapshot.texts.set(rel, data);
    return data;
  }
  return { disk, metadata: { fileExists, readFile } };
}

/** Capture project metadata before the model uses a source observation. */
export function captureTsJsSymbolMetadata(root: string, scopes: readonly string[], file: string, snapshot: TsJsSymbolMetadata) {
  try {
    const { metadata } = symbolMetadataView(root, scopes, snapshot);
    const source = resolve(root, file);
    optionsFor(metadata, configPathFor(root, metadata, source));
    for (let directory = dirname(source); ; directory = dirname(directory)) {
      metadata.readFile(join(directory, "package.json"));
      if (directory === root) break;
    }
    return null;
  } catch (error) {
    const reason = error instanceof CompilerConfigError ? error.message : sourceIoDiagnostic(error);
    if (reason === null) throw error;
    return reason;
  }
}

/** Verify one submitted symbol hypothesis using the exact retained source reads. */
export function confirmTsJsObservedSymbol(input: {
  root: string;
  scopes: readonly string[];
  texts: ReadonlyMap<string, string>;
  metadata: TsJsSymbolMetadata;
  metadataFailure: string | null;
  anchor: { file: string; span: TsJsSpan; role: "value" | "type" };
  declaration: { file: string; name: string; span: TsJsSpan | null };
  readonly proposedAliasHops?: readonly TsJsAliasHop[];
}) {
  const { root, scopes, texts, anchor, declaration, metadata: snapshot } = input;
  const report = (reason: string | null, aliasPath: readonly Location[] = []) => ({
    accepted: reason === null, reason, anchor, declaration, aliasPath,
    metadata: [...snapshot.presence].map(([file, present]) => ({ file, present,
      contentObserved: snapshot.texts.has(file) })),
  });
  if (input.metadataFailure !== null) return { ...report("SYMBOL_CHECKER_EVIDENCE_UNAVAILABLE"), diagnostic: input.metadataFailure };
  if (anchor.role === "value" && input.proposedAliasHops?.some(hop => hop.typeOnly)) {
    return report("ALIAS_BINDING_UNCONFIRMED");
  }
  try {
    const retainedAlias = input.proposedAliasHops !== undefined;
    const { disk, metadata } = symbolMetadataView(root, scopes, snapshot, retainedAlias);
    const sourceFile = resolve(root, anchor.file);
    const config = configPathFor(root, metadata, sourceFile);
    if (configPathFor(root, metadata, resolve(root, declaration.file)) !== config) return report("PROJECT_CONTEXT_UNCONFIRMED");
    const options = { ...optionsFor(metadata, config), allowJs: true, checkJs: true, skipLibCheck: true, types: [], noEmit: true };
    const retained = (file: string) => {
      const rel = repoRelative(root, file);
      return rel === null ? undefined : texts.get(rel);
    };
    const retainedDirectories = new Set<string>();
    for (const file of texts.keys()) {
      for (let directory = dirname(resolve(root, file)); repoRelative(root, directory) !== null; directory = dirname(directory)) {
        retainedDirectories.add(directory);
        if (directory === root) break;
      }
    }
    const isPackage = (file: string) => /(?:^|[/\\])package\.json$/.test(file) && repoRelative(root, file) !== null;
    const view: TsJsSourceView = {
      fileExists: file => retained(file) !== undefined || (isPackage(file) && metadata.fileExists(file)),
      readFile: file => retained(file) ?? (isPackage(file) ? metadata.readFile(file) : undefined),
      directoryExists: dir => retainedDirectories.has(resolve(dir))
        || (repoRelative(root, dir) !== null && disk.directoryExists?.(dir) === true),
      getDirectories: () => [],
      realpath: file => file,
    };
    const defaults = ts.createCompilerHost(options, true);
    const library = dirname(defaults.getDefaultLibFileName(options));
    const program = ts.createProgram([...texts.keys()].map(file => resolve(root, file)), options, {
      ...defaults, ...view, getCurrentDirectory: () => root,
      getSourceFile(file, language) {
        if (dirname(file) === library && /^lib(?:\.[\w.]+)?\.d\.ts$/i.test(relative(library, file))) {
          return defaults.getSourceFile(file, language);
        }
        const text = retained(file);
        return text === undefined ? undefined : ts.createSourceFile(file, text, language, true);
      },
    });
    const source = program.getSourceFile(sourceFile);
    const target = program.getSourceFile(resolve(root, declaration.file));
    const offset = sourceOffsets(source?.text, anchor.span);
    if (!source || !target || offset === null) return report("SYMBOL_CHECKER_EVIDENCE_UNAVAILABLE");
    const anchorSource = source;
    const { offset: start, endOffset: end } = offset;
    function unrelatedUnavailableImport(diagnostic: ts.Diagnostic) {
      const position = diagnostic.start;
      return source === target && diagnostic.code === 2307 && position !== undefined
        && anchorSource.statements.some(statement => {
          if (!ts.isImportDeclaration(statement)) return false;
          const from = statement.getStart(anchorSource);
          const to = statement.getEnd();
          return position >= from && position < to && (to <= start || from >= end);
        });
    }
    if ([...new Set([source, target])].some(file => dynamicScope(file) !== undefined || parseDiagnostics(file).length !== 0
      || program.getSemanticDiagnostics(file).some(diagnostic =>
        diagnostic.category === ts.DiagnosticCategory.Error && !unrelatedUnavailableImport(diagnostic)))) {
      return report("SYMBOL_CHECKER_EVIDENCE_UNAVAILABLE");
    }
    function atPosition(node: ts.Node): ts.Identifier | undefined {
      if (node.getStart(source) > start || node.getEnd() < end) return undefined;
      if (ts.isIdentifier(node) && node.getStart(source) === start && node.getEnd() === end) return node;
      return ts.forEachChild(node, atPosition);
    }
    const reference = atPosition(source);
    if (!reference) return report("REFERENCE_SPAN_UNCONFIRMED");
    const isType = ts.isTypeReferenceNode(reference.parent) && reference.parent.typeName === reference;
    if (isType !== (anchor.role === "type")) return report("REFERENCE_ROLE_UNCONFIRMED");
    const checker = program.getTypeChecker();
    let symbol = ts.isShorthandPropertyAssignment(reference.parent)
      ? checker.getShorthandAssignmentValueSymbol(reference.parent) : checker.getSymbolAtLocation(reference);
    const aliasPath: Location[] = [];
    const checkedHops: TsJsAliasHop[] = [];
    const seen = new Set<ts.Symbol>();
    while (symbol !== undefined && symbol.flags & ts.SymbolFlags.Alias) {
      if (seen.has(symbol) || (!isType && symbol.declarations?.some(ts.isTypeOnlyImportOrExportDeclaration))) {
        return report("ALIAS_BINDING_UNCONFIRMED");
      }
      seen.add(symbol);
      for (const alias of symbol.declarations ?? []) {
        const witness = location(root, alias);
        if (!texts.has(witness.file)) return report("ALIAS_BINDING_UNCONFIRMED");
        aliasPath.push(witness);
        if (input.proposedAliasHops !== undefined) {
          const aliasSource = alias.getSourceFile();
          const draft = namedAliasDraft(alias, aliasSource);
          const owner = ts.isImportSpecifier(alias) ? alias.parent.parent.parent
            : ts.isExportSpecifier(alias) ? alias.parent.parent : null;
          const module = owner?.moduleSpecifier;
          const modules = module === undefined ? [] : checker.getSymbolAtLocation(module)?.declarations?.filter(ts.isSourceFile) ?? [];
          const moduleFile = modules.length === 1 ? repoRelative(root, modules[0]!.fileName) : null;
          if (draft === null || moduleFile === null || !texts.has(moduleFile) || (!isType && draft.typeOnly)
            || parseDiagnostics(aliasSource).length > 0 || dynamicScope(aliasSource) !== undefined
            || configPathFor(root, metadata, aliasSource.fileName) !== config
            || program.getSemanticDiagnostics(aliasSource).some(diagnostic => diagnostic.category === ts.DiagnosticCategory.Error)) {
            return report("ALIAS_HOP_UNCONFIRMED");
          }
          checkedHops.push({ file: witness.file, targetFile: moduleFile, ...draft });
        }
      }
      symbol = checker.getImmediateAliasedSymbol(symbol);
    }
    if (input.proposedAliasHops !== undefined && !isDeepStrictEqual(checkedHops, input.proposedAliasHops)) {
      return { ...report("SUBMITTED_ALIAS_PATH_UNCONFIRMED"), checkedHops };
    }
    const definitions = isType ? symbol?.declarations?.filter(node => ts.isInterfaceDeclaration(node)
      || ts.isTypeAliasDeclaration(node) || ts.isClassLike(node) || ts.isEnumDeclaration(node)) ?? []
      : symbol?.valueDeclaration === undefined ? [] : [symbol.valueDeclaration];
    if (definitions.length !== 1) return report("DECLARATION_UNCONFIRMED");
    const name = declarationName(definitions[0]!);
    if (name === undefined || name.getText() !== declaration.name
      || !matchesSpan(location(root, name), declaration.file, sourceOffsets(target.text, declaration.span))) {
      return report("DECLARATION_UNCONFIRMED");
    }
    const { disk: current, metadata: currentMetadata } = symbolMetadataView(root, scopes, snapshot, retainedAlias);
    for (const [file, present] of snapshot.presence) {
      const absolute = resolve(root, file);
      if (present && snapshot.texts.has(file)) currentMetadata.readFile(absolute);
      else currentMetadata.fileExists(absolute);
    }
    // Named re-export checks a retained snapshot here. Its owning request
    // rechecks all source bytes within its read grant before publishing edges.
    if (!retainedAlias) {
      for (const [file, text] of texts) {
        if (current.readFile(resolve(root, file)) !== text) return report("SOURCE_OBSERVATION_CHANGED");
      }
    }
    return { ...report(null, aliasPath), ...(input.proposedAliasHops === undefined ? {} : { checkedHops }) };
  } catch (error) {
    const reason = error instanceof CompilerConfigError ? error.message : sourceIoDiagnostic(error);
    if (reason === null) throw error;
    return { ...report("SYMBOL_CHECKER_EVIDENCE_UNAVAILABLE"), diagnostic: reason };
  }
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
  allowIsolatedLocalDiagnostics?: boolean;
  localCall?: TsJsLocalCallObservation;
  callerDeclarationRef?: string;
  observedCallerText?: string;
  observedFileTexts?: ReadonlyMap<string, string>;
  onConfirmedSource?: (file: string, text: string) => void;
  mixedSourcePair?: readonly [caller: string, target: string];
  configuration?: TsJsRelationConfiguration;
  scopes?: readonly string[];
}) {
  const { root, coveredFiles, callerFile, targetFile, symbol, observed, judgement } = input;
  const specifier = observed?.rawObservation.moduleSpecifierRaw;
  const workspaceImport = typeof specifier === "string" && [...(input.configuration?.workspaceLinks?.values() ?? [])]
    .some(link => link.caller === callerFile && specifier.startsWith(link.packageName + "/"));
  let sourceView: ReturnType<typeof relationSourceView>;
  let index: ReturnType<typeof indexTsJsCode>;
  let mixedProject: ReturnType<typeof inspectMixedCallProject> | undefined;
  try {
    sourceView = relationSourceView(root, input.scopes, input.configuration);
    const pair = input.mixedSourcePair;
    if (pair !== undefined) {
      const exactImport = observed?.rawObservation.moduleSpecifierRaw;
      if (pair[0] !== callerFile || pair[1] !== targetFile || pair.some(file => !coveredFiles.includes(file))
        || typeof exactImport !== "string" || !exactImport.startsWith(".")
        || repoRelative(root, resolve(root, dirname(callerFile), exactImport)) !== targetFile) {
        throw new CompilerConfigError("mixed call verification lacks its exact physical source pair");
      }
      mixedProject = inspectMixedCallProject(root, sourceView.view, callerFile, targetFile);
    }
    const localWithDiagnostics = input.allowIsolatedLocalDiagnostics === true && judgement && pair === undefined
      && input.localCall !== undefined && callerFile === targetFile && coveredFiles.length === 1
      && /\.[cm]?js$/i.test(callerFile) ? input.localCall : undefined;
    index = indexTsJsCode({ root, files: pair ?? coveredFiles, requireValueEvidenceFor: callerFile, view: sourceView.view,
      ...(workspaceImport ? { requireWorkspaceProgramEvidence: true } : {}),
      ...(localWithDiagnostics === undefined ? {} : { localCallWithIsolatedDiagnostics: localWithDiagnostics }),
      ...(mixedProject === undefined ? {} : { tsconfig: mixedProject.path, mixedProjectOptions: mixedProject.options }) });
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
  const local = input.localCall;
  const localSpansMatch = local === undefined || (targetFile === callerFile && local.calleeName === symbol
    && local.callSiteRef === observed?.rawObservation.callSiteRef && observed.rawObservation.bindingKind === "local"
    && local.declarationRef === `decl:${targetFile}#top:${symbol}`
    && call !== undefined
    && matchesSpan(call.source, callerFile, sourceOffsets(callerText, local.callSpan))
    && matchesSpan(call.callerSpan, callerFile, sourceOffsets(callerText, local.callerSpan))
    && matchesSpan(call.targetSpan, callerFile, sourceOffsets(callerText, local.declarationSpan))
    && matchesSpan(target, callerFile, sourceOffsets(callerText, local.nameSpan)));
  const verifyImport = observed?.rawObservation.bindingKind === "import";
  const reads = index.trace.reads.map(read => {
    const failure = read.file === null ? undefined : failures.get(read.file);
    return failure === undefined ? read : { file: read.file, outcome: "failed", diagnostics: [failure] };
  });
  const fileUnreadable = index.trace.reads.some(read => read.outcome === "failed" && "diagnostics" in read
    && Array.isArray(read.diagnostics) && read.diagnostics.includes("SOURCE_UNREADABLE"));
  const changedSources = index.trace.reads.flatMap(({ file, outcome }) => {
    const observedText = file === null ? undefined : input.observedFileTexts?.get(file);
    return file !== null && outcome === "read" && observedText !== undefined
      && view.readFile(resolve(root, file)) !== observedText ? [file] : [];
  });
  let freshnessIssue: string | undefined;
  if (((local !== undefined && localSpansMatch) || workspaceImport) && changedSources.length === 0) {
    try {
      const current = relationSourceView(root, input.scopes, input.configuration);
      for (const { file, outcome } of reads) {
        if (file === null || outcome !== "read") continue;
        const absolute = resolve(root, file);
        if (current.view.readFile(absolute) !== view.readFile(absolute)) changedSources.push(file);
      }
    } catch (error) {
      const diagnostic = error instanceof CompilerConfigError ? error.message : sourceIoDiagnostic(error);
      if (diagnostic === null) throw error;
      freshnessIssue = diagnostic;
    }
  }
  const unavailableCallerDependencies = input.mixedSourcePair === undefined ? [] : index.dependencies.filter(edge =>
    edge.file === callerFile && (edge.resolution !== "resolved" || edge.target === null || !input.mixedSourcePair!.includes(edge.target)));
  const reason = fileUnreadable || unavailableCallerDependencies.length > 0 || freshnessIssue !== undefined ? "compiler_confirmation_failed"
    : target === null ? "call_span_unconfirmed" : !callerMatches ? "caller_declaration_unconfirmed"
    : requestedTarget === null ? "requested_declaration_unconfirmed"
    : verifyImport && !matchesDirectImport(call?.directImport ?? null, observed.rawObservation, callerText) ? "observed_import_unconfirmed"
    : verifyImport && !observedTargetMatches ? "observed_declaration_unconfirmed"
    : !localSpansMatch ? "observed_local_declaration_unconfirmed"
    : (target.symbolId === requestedTarget.symbolId) !== judgement ? "model_disagrees"
    : input.observedCallerText !== undefined && input.observedCallerText !== callerText ? "observed_caller_source_changed"
    : changedSources.length > 0 ? "observed_source_changed" : null;
  if (reason === null && input.onConfirmedSource !== undefined) {
    for (const { file, outcome } of index.trace.reads) {
      if (file === null || outcome !== "read") continue;
      const text = view.readFile(resolve(root, file));
      if (text !== undefined) input.onConfirmedSource(file, text);
    }
  }
  return { backend: index.trace.backend, reads,
    source: call?.source ?? null, caller, directImport: call?.directImport ?? null, target, requestedTarget, reason,
    ...(mixedProject === undefined ? {} : { mixedProject: mixedProject.receipt }),
    ...(local === undefined ? {} : { localCall: local, callerSpan: call?.callerSpan ?? null, targetSpan: call?.targetSpan ?? null }),
    ...(freshnessIssue === undefined ? {} : { diagnostic: freshnessIssue }),
    ...(unavailableCallerDependencies.length === 0 ? {} : {
      diagnostic: "mixed call caller has dependencies outside its admitted source pair", unavailableCallerDependencies,
    }),
    ...(changedSources.length === 0 ? {} : { changedSources }) };
}
