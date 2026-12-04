import ts from "typescript";

export type TsJsAliasToken = Readonly<{ raw: string; decoded: string; offset: number; endOffset: number }>;
export type TsJsAliasDraft = Readonly<{
  kind: "import" | "reexport";
  incoming: TsJsAliasToken;
  exposed: TsJsAliasToken;
  module: TsJsAliasToken;
  typeOnly: boolean;
}>;
export type TsJsAliasHop = TsJsAliasDraft & { file: string; targetFile: string };

export function namedAliasDraft(node: ts.Node, source: ts.SourceFile): TsJsAliasDraft | null {
  if (!ts.isImportSpecifier(node) && !ts.isExportSpecifier(node)) return null;
  const importClause = ts.isImportSpecifier(node) ? node.parent.parent : undefined;
  const owner = importClause?.parent ?? node.parent.parent;
  if (!ts.isImportDeclaration(owner) && !ts.isExportDeclaration(owner)) return null;
  const module = owner.moduleSpecifier;
  if (module === undefined || !ts.isStringLiteral(module) || !ts.isIdentifier(node.name)
    || (node.propertyName !== undefined && !ts.isIdentifier(node.propertyName))) return null;
  const token = (item: ts.Identifier | ts.StringLiteral) => ({ raw: item.getText(source), decoded: item.text,
    offset: item.getStart(source), endOffset: item.end });
  return { kind: importClause === undefined ? "reexport" : "import", incoming: token(node.propertyName ?? node.name),
    exposed: token(node.name), module: token(module),
    typeOnly: node.isTypeOnly || (ts.isExportDeclaration(owner) ? owner.isTypeOnly : importClause?.isTypeOnly === true) };
}
