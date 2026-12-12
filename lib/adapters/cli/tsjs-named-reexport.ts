import { randomUUID } from "node:crypto";
import ts from "typescript";
import { spanKey, type TsJsSpan } from "../../filters/tsjs-symbol-table-policy.js";
import { encodeNamedDeclarationAction } from "../../training/tsjs-named-declaration-encoder.js";
import type { UnifiedTensors } from "../../training/unified-forward.js";
import { confirmTsJsObservedSymbol, dynamicScope, type TsJsSymbolMetadata } from "./tsjs-code-index.js";
import { namedAliasDraft, type TsJsAliasDraft, type TsJsAliasHop } from "./tsjs-named-alias-syntax.js";
import { observeTsJsReferencesInRetainedSource, resolveLexicalModuleSpecifier,
  tsJsLexicalSpan, type TsJsNamedReferenceToken } from "./tsjs-symbol-table-adapter.js";
import { scoreTsJsSymbolGroup } from "./tsjs-symbol-candidate-evidence.js";

type Declaration = { ref: string; file: string; name: string; sourceToken: string; kind: string; span: TsJsSpan; nameSpan: TsJsSpan };
type Draft = TsJsAliasDraft & {
  file: string; sourceReceiptRef: string; ref: string; resolution: ReturnType<typeof resolveLexicalModuleSpecifier>;
};
type Route = { root: Declaration; hops: readonly TsJsAliasHop[]; draftRefs: readonly string[];
  importResolution: Draft["resolution"]; reexportResolution: Draft["resolution"] | undefined };

function* aliasRoutes(declaration: Declaration, consumer: Draft, bridges: readonly Draft[]): Generator<Route> {
  const route = (bridge?: Draft): Route => {
    const firstFile = bridge?.file ?? declaration.file;
    const hop = (draft: Draft, targetFile: string): TsJsAliasHop => {
      const { kind, file, incoming, exposed, module, typeOnly } = draft;
      return { kind, file, incoming, exposed, module, typeOnly, targetFile };
    };
    return { root: declaration, hops: [hop(consumer, firstFile), ...(bridge === undefined ? [] : [hop(bridge, declaration.file)])],
      draftRefs: bridge === undefined ? [consumer.ref] : [consumer.ref, bridge.ref],
      importResolution: consumer.resolution, reexportResolution: bridge?.resolution };
  };
  if (consumer.incoming.decoded === declaration.name && consumer.file !== declaration.file) yield route();
  for (const bridge of bridges) {
    if (bridge.file !== consumer.file && bridge.file !== declaration.file
      && bridge.incoming.decoded === declaration.name) yield route(bridge);
  }
}

function aliasInput(token: TsJsNamedReferenceToken, actual?: Route) {
  const vector = new Array<number>(64).fill(0);
  const missingMode: { slot: number; field: string; reason: string }[] = [];
  function moduleAgreement(slot: number, field: string, resolution: Draft["resolution"], target: string) {
    if (resolution.kind === "resolved") vector[slot] = Number(resolution.file === target);
    else {
      vector[slot] = -1;
      missingMode.push({ slot, field, reason: resolution.kind });
    }
  }
  vector[actual === undefined ? 26 : 25] = 1;
  vector[32] = Number(token.role === "type");
  vector[35] = Number(token.nearest.length > 0);
  if (actual !== undefined) {
    const [first, second] = actual.hops;
    vector[27] = actual.hops.length / 2;
    moduleAgreement(28, "import_module_agreement", actual.importResolution, first!.targetFile);
    vector[29] = second === undefined ? 0 : Number(first!.incoming.decoded === second.exposed.decoded);
    if (actual.reexportResolution !== undefined) {
      moduleAgreement(30, "reexport_module_agreement", actual.reexportResolution, actual.root.file);
    }
    vector[31] = Number((second ?? first)!.incoming.decoded === actual.root.name);
    vector[33] = Number(first!.typeOnly);
    vector[34] = Number(second?.typeOnly === true);
    vector[36] = Number(actual.importResolution.kind === "ambiguous_module"
      || actual.reexportResolution?.kind === "ambiguous_module");
  }
  return { vector, missingMode };
}

export function runNamedReexportReferences(input: {
  repo: string; scopes: readonly string[]; name: string; mode: "one" | "all";
  texts: ReadonlyMap<string, string>; receipts: ReadonlyMap<string, string>; declarations: readonly Declaration[];
  metadata: TsJsSymbolMetadata; metadataFailure: string | null; tensors: UnifiedTensors;
  sourceCoverageComplete: boolean;
}) {
  const { repo, scopes, name, mode, texts, receipts, declarations, metadata, metadataFailure, tensors, sourceCoverageComplete } = input;
  const files = new Set(texts.keys());
  const grants = { occurrencesPerFile: 128, candidates: 128 };
  const drafts: Draft[] = [];
  const bridgesByExposedName = new Map<string, Draft[]>();
  const gaps: { file: string; reason: string; offset?: number }[] = [];
  for (const [file, sourceText] of texts) {
    const sourceReceiptRef = receipts.get(file);
    if (sourceReceiptRef === undefined) throw new TypeError("alias draft requires an admitted source receipt");
    const ast = ts.createSourceFile(file, sourceText, ts.ScriptTarget.Latest, true);
    const dynamic = dynamicScope(ast);
    if (dynamic !== undefined) gaps.push({ file, reason: "alias_dynamic_scope", offset: dynamic.getStart(ast) });
    if (ast.referencedFiles.length > 0 || ast.typeReferenceDirectives.length > 0 || ast.libReferenceDirectives.length > 0) {
      gaps.push({ file, reason: "alias_directive_dependency_out_of_slice" });
    }
    const opaqueModule = ts.forEachChild(ast, function findOpaqueModule(node): ts.Node | undefined {
      if (ts.isImportEqualsDeclaration(node) || ts.isModuleDeclaration(node) || ts.isImportTypeNode(node)
        || (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword
          || (ts.isIdentifier(node.expression) && node.expression.text === "require")))) return node;
      return ts.forEachChild(node, findOpaqueModule);
    });
    if (opaqueModule !== undefined) gaps.push({ file, reason: "alias_module_context_out_of_slice", offset: opaqueModule.getStart(ast) });
    for (const node of ast.statements) {
      if (!ts.isImportDeclaration(node) && !ts.isExportDeclaration(node)) continue;
      if (node.moduleSpecifier === undefined) continue;
      const named = ts.isImportDeclaration(node) ? node.importClause?.namedBindings : node.exportClause;
      if (named === undefined || (!ts.isNamedImports(named) && !ts.isNamedExports(named))) {
        gaps.push({ file, reason: "alias_shape_out_of_slice", offset: node.getStart(ast) });
        continue;
      }
      if (ts.isImportDeclaration(node) && node.importClause?.name !== undefined) {
        gaps.push({ file, reason: "default_import_out_of_slice", offset: node.importClause.name.getStart(ast) });
      }
      for (const specifier of named.elements) {
        const draft = namedAliasDraft(specifier, ast);
        if (draft === null) {
          gaps.push({ file, reason: "alias_shape_out_of_slice", offset: specifier.getStart(ast) });
          continue;
        }
        const observed = { ...draft, file, sourceReceiptRef, ref: JSON.stringify([sourceReceiptRef, draft.exposed.offset]),
          resolution: resolveLexicalModuleSpecifier(file, draft.module.decoded, files) };
        drafts.push(observed);
        if (observed.resolution.kind !== "resolved") {
          gaps.push({ file, reason: observed.resolution.kind, offset: draft.module.offset });
        }
        if (draft.kind === "reexport") {
          const matching = bridgesByExposedName.get(draft.exposed.decoded) ?? [];
          matching.push(observed);
          bridgesByExposedName.set(draft.exposed.decoded, matching);
        }
      }
    }
  }
  const references: { file: string; span: TsJsSpan; role: "type" | "value"; declarationRef: string; declarationSpan: TsJsSpan;
    declarationNameSpan: TsJsSpan; sourceReceiptRef: string; aliasPath: readonly TsJsAliasHop[]; candidateRef: string }[] = [];
  const groups = [];
  const excludedProperties: { file: string; sourceReceiptRef: string; span: TsJsSpan }[] = [];
  const observed = new Set<string>();
  let unvisited = 0;
  let evaluatedCandidates = 0;
  for (const [file, text] of texts) {
    let occurrences = 0;
    function canVisit(offset: number) {
      if (occurrences++ < grants.occurrencesPerFile) return true;
      if (occurrences === grants.occurrencesPerFile + 1) gaps.push({ file, reason: "alias_occurrence_limit", offset });
      unvisited += 1;
      return false;
    }
    const consumers = drafts.filter(draft => draft.kind === "import" && draft.file === file);
    for (const consumer of consumers) {
      const alternatives: Route[] = [];
      collect: for (const declaration of declarations) {
        for (const route of aliasRoutes(declaration, consumer, bridgesByExposedName.get(consumer.incoming.decoded) ?? [])) {
          alternatives.push(route);
          if (alternatives.length >= grants.candidates) break collect;
        }
      }
      if (alternatives.length === 0) {
        if (declarations.length > 0 || consumer.resolution.kind !== "resolved") {
          gaps.push({ file, reason: "alias_route_unobserved", offset: consumer.exposed.offset });
        }
        continue;
      }
      for (const token of observeTsJsReferencesInRetainedSource(file, text, consumer.exposed.decoded)) {
        if (token.start === consumer.exposed.offset || token.start === consumer.incoming.offset) continue;
        const key = JSON.stringify([file, token.start, token.end]);
        if (observed.has(key)) continue;
        observed.add(key);
        if (token.staticKey) continue;
        if (token.dotPropertyName) {
          excludedProperties.push({ file, sourceReceiptRef: receipts.get(file)!, span: token.editorSpan });
          continue;
        }
        if (!canVisit(token.start)) continue;
        if (token.role === "unsupported") {
          gaps.push({ file, reason: "alias_occurrence_role_unconfirmed", offset: token.start });
          continue;
        }
        if (mode === "one" && references.length > 0) {
          unvisited += 1;
          continue;
        }
        const optionCount = alternatives.length + 1;
        if (evaluatedCandidates + optionCount > grants.candidates) {
          if (!gaps.some(gap => gap.reason === "alias_candidate_limit")) {
            gaps.push({ file, reason: "alias_candidate_limit", offset: token.start });
          }
          unvisited += 1;
          continue;
        }
        evaluatedCandidates += optionCount;
        const candidates = [...alternatives.map(route => ({
          candidateRef: randomUUID(), action: "verify_alias_binding" as const, route, ...aliasInput(token, route),
        })), { candidateRef: randomUUID(), action: "insufficient_evidence" as const, ...aliasInput(token) }];
        const { selected, scores, reason } = scoreTsJsSymbolGroup(candidates, tensors);
        let verification: ReturnType<typeof confirmTsJsObservedSymbol> | null = null;
        if (selected?.action === "verify_alias_binding") {
          const root = selected.route.root;
          const declaration = tsJsLexicalSpan(texts.get(root.file)!, root.nameSpan);
          verification = confirmTsJsObservedSymbol({ root: repo, scopes, texts, metadata, metadataFailure,
            anchor: { file, role: token.role, span: token.span }, declaration: { file: root.file, name: root.name, span: declaration },
            proposedAliasHops: selected.route.hops });
          if (verification.accepted) references.push({ file, span: token.editorSpan, role: token.role,
            declarationRef: root.ref, declarationSpan: root.span, declarationNameSpan: root.nameSpan,
            sourceReceiptRef: receipts.get(file)!, aliasPath: selected.route.hops, candidateRef: selected.candidateRef });
        }
        groups.push({ file, occurrence: token.editorSpan, sourceReceiptRef: receipts.get(file),
          candidates, scores, selected: selected?.candidateRef ?? null, verification, reason });
        if (verification?.accepted !== true) gaps.push({ file, reason: verification?.reason ?? reason ?? "alias_binding_unresolved", offset: token.start });
      }
    }
    for (const token of observeTsJsReferencesInRetainedSource(file, text, name)) {
      if (token.staticKey || declarations.some(declaration => declaration.file === file && spanKey(declaration.nameSpan) === spanKey(token.editorSpan))
        || drafts.some(draft => draft.file === file && (draft.incoming.offset === token.start || draft.exposed.offset === token.start))
        || observed.has(JSON.stringify([file, token.start, token.end]))) continue;
      if (token.dotPropertyName) {
        excludedProperties.push({ file, sourceReceiptRef: receipts.get(file)!, span: token.editorSpan });
        continue;
      }
      if (!canVisit(token.start)) continue;
      gaps.push({ file, reason: "non_alias_reference_unresolved", offset: token.start });
    }
  }
  if (metadataFailure !== null) gaps.push({ file: ".", reason: metadataFailure });
  const complete = sourceCoverageComplete && gaps.length === 0 && unvisited === 0;
  const witnessed = references.length > 0;
  const outcome = witnessed && (mode === "one" || complete) ? "witnessed_references"
    : !complete ? null : declarations.length === 0 ? "declaration_absent" : "references_absent";
  const action = outcome === null ? "insufficient_evidence" : "finish";
  const candidate = { candidateRef: randomUUID(), action, vector: encodeNamedDeclarationAction(action, {
    remaining: unvisited > 0, incomplete: !complete, pending: unvisited > 0 || gaps.length > 0, witnessed, one: mode === "one",
  }), missingMode: [] };
  const terminal = scoreTsJsSymbolGroup([candidate], tensors);
  return { outcome: terminal.selected?.action === "finish" ? outcome : null,
    reason: terminal.reason ?? (outcome === null ? "alias_reference_obligations_open" : null),
    references, drafts, groups, excludedProperties, coverage: { complete, evaluatedCandidates, unvisited, gaps },
    terminal: { candidates: [candidate], selected: terminal.selected?.candidateRef ?? null, scores: terminal.scores } };
}
