import ts from "typescript";
import { isDeepStrictEqual } from "node:util";
import type { TsJsSpan } from "../../filters/tsjs-symbol-table-policy.js";
import { checkJavaScriptSyntax } from "./javascript-source-syntax.js";
import { isTsJsPositionWrite, tsJsCodePointOffsets, type TsJsNamedReferenceToken } from "./tsjs-symbol-table-adapter.js";

type DeclarationClaim = Readonly<{
  name: string; kind: string; sourceToken: string; span: TsJsSpan; nameSpan: TsJsSpan;
}>;

function retainedProgram(file: string, text: string) {
  const options = { allowJs: true, noResolve: true, noLib: true, noEmit: true, types: [] };
  const host = ts.createCompilerHost(options, true);
  host.getSourceFile = (path, language) => path === file
    ? ts.createSourceFile(path, text, language, true) : undefined;
  host.fileExists = path => path === file;
  host.readFile = path => path === file ? text : undefined;
  return ts.createProgram([file], options, host);
}

function compilerSpan(source: ts.SourceFile, node: ts.Node): TsJsSpan {
  const position = (offset: number) => {
    const { line } = source.getLineAndCharacterOfPosition(offset);
    return [line + 1, Array.from(source.text.slice(source.getLineStarts()[line], offset)).length + 1] as const;
  };
  const [startLine, startCol] = position(node.getStart(source));
  const [endLine, endCol] = position(node.getEnd());
  return { startLine, startCol, endLine, endCol };
}

function declarationOwner(binding: ts.Node) {
  let declaration = binding;
  while (ts.isBindingElement(declaration) || ts.isObjectBindingPattern(declaration) || ts.isArrayBindingPattern(declaration)) {
    declaration = declaration.parent;
  }
  const kind = ts.isVariableDeclaration(declaration) ? "variable" : ts.isParameter(declaration) ? "parameter"
    : ts.isFunctionDeclaration(declaration) ? "function" : ts.isClassDeclaration(declaration) ? "class"
      : ts.isEnumDeclaration(declaration) ? "enum" : ts.isInterfaceDeclaration(declaration) ? "interface"
        : ts.isTypeAliasDeclaration(declaration) ? "type_alias" : null;
  return { declaration, kind };
}

/** A cast or TS-only declaration in a JavaScript file cannot prove closure. */
export function namedDeclarationSyntaxDiagnostics(file: string, text: string): readonly string[] {
  const program = retainedProgram(file, text);
  const source = program.getSourceFile(file);
  if (source === undefined) return ["declaration_source_unavailable"];
  return program.getSyntacticDiagnostics(source).map(diagnostic => ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"));
}

/** Check a declaration submission against one exact retained source read. */
export function verifyRetainedNamedDeclarations(file: string, text: string, claims: readonly DeclarationClaim[]) {
  const program = retainedProgram(file, text);
  const source = program.getSourceFile(file);
  if (source === undefined) return claims.map(() => ({ accepted: false, reason: "declaration_source_unavailable" as const }));
  if (program.getSyntacticDiagnostics(source).length > 0) {
    return claims.map(() => ({ accepted: false, reason: "declaration_source_syntax_unconfirmed" as const }));
  }
  const checker = program.getTypeChecker();
  const spanOf = (node: ts.Node) => compilerSpan(source, node);
  const exactIdentifiers: ts.Identifier[] = [];
  function collect(node: ts.Node) {
    if (ts.isIdentifier(node)) exactIdentifiers.push(node);
    ts.forEachChild(node, collect);
  }
  collect(source);
  return claims.map(claim => {
    const identifier = exactIdentifiers.find(node => node.text === claim.name && node.getText(source) === claim.sourceToken
      && isDeepStrictEqual(spanOf(node), claim.nameSpan));
    if (identifier === undefined) return { accepted: false, reason: "declaration_identifier_unconfirmed" as const };
    const binding = identifier.parent;
    if ((binding as ts.NamedDeclaration).name !== identifier
      || !checker.getSymbolAtLocation(identifier)?.declarations?.includes(binding as ts.Declaration)) {
      return { accepted: false, reason: "declaration_binding_unconfirmed" as const };
    }
    const { declaration, kind } = declarationOwner(binding);
    const span = spanOf(declaration);
    if (kind !== claim.kind || !isDeepStrictEqual(span, claim.span)) {
      return { accepted: false, reason: "declaration_extent_unconfirmed" as const };
    }
    return { accepted: true, reason: null, kind, span, nameSpan: spanOf(identifier) };
  });
}

/** Build the census and a verifier over one isolated module receipt. */
export function localNamedReferenceVerifier(file: string, text: string, name: string, hasLocalDeclaration: boolean) {
  const program = retainedProgram(file, text);
  const source = program.getSourceFile(file);
  if (source === undefined || !ts.isExternalModule(source) || source.referencedFiles.length > 0
    || source.typeReferenceDirectives.length > 0 || source.libReferenceDirectives.length > 0
    || program.getSyntacticDiagnostics(source).length > 0) return null;
  const tokens = new Map<number, ts.Identifier>();
  const sourceFile = source;
  const allowStaticImports = hasLocalDeclaration && file.endsWith(".mjs");
  let externalContext = false;
  let hasStaticImports = false;
  function observe(node: ts.Node, inStaticImport = false) {
    const staticImport = ts.isImportDeclaration(node);
    hasStaticImports ||= staticImport;
    const importContext = inStaticImport || staticImport;
    if ((staticImport && !allowStaticImports) || ts.isImportEqualsDeclaration(node) || ts.isModuleDeclaration(node)
      || (ts.isImportSpecifier(node) && node.propertyName?.text === name)
      || (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined)
      || ts.isWithStatement(node) || ts.isImportTypeNode(node)
      || (ts.isIdentifier(node) && node.text === "eval")
      || node.kind === ts.SyntaxKind.ImportKeyword) externalContext = true;
    if (ts.isIdentifier(node) && node.text === name) {
      if (importContext) externalContext = true;
      tokens.set(node.getStart(sourceFile), node);
    }
    ts.forEachChild(node, child => observe(child, importContext));
  }
  observe(source);
  if (externalContext || (hasStaticImports && checkJavaScriptSyntax(text, true) !== null)) return null;
  const census = [...tokens.values()].map(token => {
    const { parent } = token;
    const owner = declarationOwner(parent);
    const excludes = ((parent as ts.NamedDeclaration).name === token && owner.kind !== null)
      || (ts.isPropertyAssignment(parent) && parent.name === token)
      || (ts.isBindingElement(parent) && parent.propertyName === token);
    return { start: token.getStart(sourceFile), end: token.getEnd(), editorSpan: compilerSpan(sourceFile, token), excluded: excludes };
  });
  function verify(occurrence: TsJsNamedReferenceToken, claim: { name: string; span: TsJsSpan | null }) {
    const reference = tokens.get(occurrence.start);
    const offset = claim.span === null ? null : tsJsCodePointOffsets(text, claim.span);
    if (reference === undefined || occurrence.role === "unsupported" || reference.end !== occurrence.end
      || reference.getText(sourceFile) !== occurrence.sourceToken || !isDeepStrictEqual(compilerSpan(sourceFile, reference), occurrence.editorSpan)
      || isTsJsPositionWrite(reference, node => node.parent)
      || offset === null) return null;
    const target = tokens.get(offset.offset);
    if (target === undefined || target.end !== offset.endOffset || target.text !== claim.name || target === reference
      || (target.parent as ts.NamedDeclaration).name !== target) return null;
    const typePosition = ts.isTypeReferenceNode(reference.parent) && reference.parent.typeName === reference;
    if (typePosition !== (occurrence.role === "type")) return null;
    const checker = program.getTypeChecker();
    const resolved = ts.isShorthandPropertyAssignment(reference.parent)
      ? checker.getShorthandAssignmentValueSymbol(reference.parent) : checker.getSymbolAtLocation(reference);
    const declaration = target.parent;
    if (resolved === undefined || resolved !== checker.getSymbolAtLocation(target) || !resolved.declarations?.includes(declaration as ts.Declaration)) {
      return null;
    }
    if (typePosition) {
      const definitions = resolved.declarations.filter(node => ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)
        || ts.isClassLike(node) || ts.isEnumDeclaration(node));
      if (definitions.length !== 1 || definitions[0] !== declaration) return null;
    } else if (resolved.valueDeclaration !== declaration) return null;
    const owner = declarationOwner(declaration);
    if (owner.kind === null) return null;
    return { name, sourceToken: target.getText(sourceFile), kind: owner.kind,
      span: compilerSpan(sourceFile, owner.declaration), nameSpan: compilerSpan(sourceFile, target) };
  }
  return { census, verify };
}
