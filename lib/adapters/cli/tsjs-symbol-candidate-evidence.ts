import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { isJavaScriptSourceName, isTypeScriptSourceName, spanKey, type TsJsSymbolKind } from "../../filters/tsjs-symbol-table-policy.js";
import { repoRelative } from "./source-path.js";
import {
  observeTsJsCallGraphScope, observeTsJsSymbolEvidenceFile, resolveLexicalModuleSpecifier,
} from "./tsjs-symbol-table-adapter.js";
import { captureTsJsSymbolMetadata, confirmTsJsObservedSymbol, type TsJsSymbolMetadata } from "./tsjs-code-index.js";
import { forwardUnifiedScore, type UnifiedTensors } from "../../training/unified-forward.js";
import { loadFeatureThresholdsFromFile, loadMissingModeTableFromFile } from "../../training/unified-thresholds.js";
import {
  loadUnifiedModelPackageFromFile, MODEL_INCOMPATIBLE, NAMED_DECLARATION_MODEL_ID, NAMED_DECLARATION_ENCODER_VERSION,
  NAMED_REEXPORT_MODEL_ID, NAMED_REEXPORT_ENCODER_VERSION,
  SYMBOL_SELECTOR_ENCODER_VERSION,
  SYMBOL_SELECTOR_MODEL_ID, UnifiedModelPackageError,
} from "../../training/unified-model-package.js";

const slots = [
  "read_action", "verify_action", "insufficient_evidence_action",
  "anchor_value_role", "anchor_type_role", "already_observed_import_points_to_file",
  "unread_export_agreement", "observed_name_agreement", "observed_type_capability",
  "observed_value_capability", "local_declaration", "nearest_value_scope",
  "observed_import_points_to_declaration_file", "declaration_has_export_modifier",
  "local_value_scope_declaration_present", "observed_import_is_type_only",
] as const;
type Slot = typeof slots[number];
type Fact = { value: 0 | 1 } | { missing: string };
type Facts = Partial<Record<Slot, Fact>>;
type SourceEvidence = Extract<Awaited<ReturnType<typeof observeTsJsSymbolEvidenceFile>>, { status: "observed" }>;
type PositionAnchor = NonNullable<SourceEvidence["lexicalIndex"]["anchor"]>;

function project(facts: Facts) {
  const vector = new Array<number>(64).fill(0);
  const missingMode: { slot: number; field: Slot; reason: string }[] = [];
  for (const [slot, field] of slots.entries()) {
    const fact = facts[field];
    if (fact === undefined) continue;
    if ("value" in fact) vector[slot] = fact.value;
    else {
      vector[slot] = -1;
      missingMode.push({ slot, field, reason: fact.missing });
    }
  }
  return { vector, missingMode };
}

function observed(flag: boolean): Fact {
  return { value: flag ? 1 : 0 };
}

function capabilities(kind: TsJsSymbolKind): { type: Fact; value: Fact } {
  if (kind === "interface" || kind === "type_alias") return { type: observed(true), value: observed(false) };
  if (kind === "class" || kind === "enum") return { type: observed(true), value: observed(true) };
  if (kind === "function" || kind === "variable") return { type: observed(false), value: observed(true) };
  return { type: { missing: "declaration_kind_outside_projection" }, value: { missing: "declaration_kind_outside_projection" } };
}

function positionFacts(anchor: PositionAnchor, importSpec: { typeOnly: boolean } | null): Facts {
  return {
    anchor_value_role: observed(anchor.role === "value"), anchor_type_role: observed(anchor.role === "type"),
    local_value_scope_declaration_present: anchor.role === "value" ? observed(anchor.nearest.length > 0)
      : { missing: "type_scope_outside_projection" },
    observed_import_is_type_only: importSpec === null ? { missing: "unique_import_not_observed" } : observed(importSpec.typeOnly),
  };
}

function positionStop(common: Facts) {
  return { candidateRef: randomUUID(), action: { kind: "insufficient_evidence" as const },
    ...project({ ...common, insufficient_evidence_action: observed(true) }) };
}

function localPositionDeclarations(data: SourceEvidence, file: string, name: string) {
  const knownSpans = new Set(data.symbols.map(declaration => spanKey(declaration.declSpan)));
  const localDeclarations = data.lexicalIndex.localDeclarations
    .filter(declaration => declaration.name === name && !knownSpans.has(spanKey(declaration.span)))
    .map(({ name, kind, span, nameSpan }) => ({ name, kind, file, declSpan: span, nameSpan,
      visibility: "module_private" }));
  return [...data.symbols, ...localDeclarations];
}

type PositionDeclaration = ReturnType<typeof localPositionDeclarations>[number];
function bindingCandidate(declaration: PositionDeclaration, anchor: PositionAnchor, local: boolean,
  common: Facts, importFile: string | null, evidenceRefs: string[]) {
  const { type, value } = capabilities(declaration.kind);
  const lexicalRef = `lexical:${declaration.file}@${spanKey(declaration.declSpan)}`;
  return { candidateRef: randomUUID(), action: { kind: "verify_binding" as const, declaration: {
    file: declaration.file, name: declaration.name, span: declaration.nameSpan, kind: declaration.kind,
  } }, evidenceRefs, ...project({
    ...common, verify_action: observed(true),
    observed_name_agreement: observed(true), observed_type_capability: type, observed_value_capability: value,
    local_declaration: observed(local),
    nearest_value_scope: local && anchor.role === "value" ? observed(anchor.nearest.some(binding => binding.ref === lexicalRef))
      : { missing: local ? "type_scope_outside_projection" : "separate_module" },
    observed_import_points_to_declaration_file: importFile !== null ? observed(declaration.file === importFile)
      : { missing: "module_path_unresolved" },
    declaration_has_export_modifier: observed(declaration.visibility === "exported"),
  }) };
}

export function localObservedSymbolBindingGroup(data: SourceEvidence, file: string, anchor: PositionAnchor, receiptRef: string) {
  const common = positionFacts(anchor, null);
  return [...localPositionDeclarations(data, file, anchor.name).filter(declaration => declaration.name === anchor.name)
    .map(declaration => bindingCandidate(declaration, anchor, true, common, null, [receiptRef])), positionStop(common)];
}

export function scoreTsJsSymbolGroup<Candidate extends { candidateRef: string; vector: readonly number[] }>(
  candidates: readonly Candidate[], tensors: UnifiedTensors,
) {
  const scores = candidates.map(candidate => ({
    candidateRef: candidate.candidateRef, score: forwardUnifiedScore(candidate.vector, tensors),
  })).sort((left, right) => right.score - left.score);
  const finite = scores.every(item => Number.isFinite(item.score));
  const [best, next] = scores;
  const winner = finite && best !== undefined && (next === undefined || best.score > next.score) ? best : null;
  return {
    scores,
    selected: winner === null ? undefined : candidates.find(item => item.candidateRef === winner.candidateRef),
    reason: !finite ? "MODEL_SCORE_NONFINITE" : winner === null ? "MODEL_SCORE_TIE" : null,
  };
}

export async function loadTsJsSymbolSelector(packagePath: string, operation: "position" | "name" | "reexport") {
  const loaded = await loadUnifiedModelPackageFromFile(packagePath);
  const { modelId, encoderVersion, route, version } = loaded.package;
  const named = modelId === NAMED_DECLARATION_MODEL_ID && encoderVersion === NAMED_DECLARATION_ENCODER_VERSION;
  const reexport = modelId === NAMED_REEXPORT_MODEL_ID && encoderVersion === NAMED_REEXPORT_ENCODER_VERSION;
  const positional = modelId === SYMBOL_SELECTOR_MODEL_ID && encoderVersion === SYMBOL_SELECTOR_ENCODER_VERSION;
  const permitted = operation === "reexport" ? reexport : reexport || named || (operation === "position" && positional);
  if (!permitted || route.domain !== "tsjs" || route.decisionKind !== "R") {
    throw new UnifiedModelPackageError(MODEL_INCOMPATIBLE, `expected a dedicated tsjs/R symbol selector for ${operation}`);
  }
  const thresholds = await loadFeatureThresholdsFromFile(loaded.resolvedResources.thresholdsPath);
  await loadMissingModeTableFromFile(loaded.resolvedResources.missingModeTablePath);
  if (thresholds.route !== "tsjs/R") throw new UnifiedModelPackageError(MODEL_INCOMPATIBLE, "symbol thresholds use another route");
  const { tensors } = loaded.bind();
  return { model: { modelId, version, route, encoderVersion, packageRef: loaded.packagePath }, tensors };
}

export async function observeTsJsSymbolCandidates(input: {
  repo: string;
  scopes: readonly string[];
  anchorFile: string;
  position: { line: number; column: number };
  readFile?: string;
  packagePath?: string;
}) {
  if (input.packagePath !== undefined && input.readFile !== undefined) {
    throw new TypeError("symbol model requests accept only model-selected supplemental reads");
  }
  const loaded = input.packagePath === undefined ? null : await loadTsJsSymbolSelector(input.packagePath, "position");
  const model = loaded?.model ?? null;
  const modelSelections: unknown[] = [];
  const sourceTexts = new Map<string, string>();
  const metadata: TsJsSymbolMetadata = { texts: new Map(), presence: new Map() };
  let metadataFailure: string | null = null;
  const requestRef = randomUUID();
  const context = { requestRef, repo: input.repo, scopes: input.scopes, anchorFile: input.anchorFile,
    position: input.position, language: isTypeScriptSourceName(input.anchorFile) ? "typescript" : "javascript",
    readBudget: 1, configuration: model === null ? "syntax_only" : "scope_admitted" };
  const reads: {
    path: string; receiptRef: string; requestedBy: "bound_anchor" | "explicit_probe" | "model";
    status: "read" | "failed"; textLength?: number; lineCount?: number; reason?: string;
  }[] = [];
  const groups: { stage: "file" | "identity"; evidenceRefs: readonly string[]; candidates: readonly unknown[] }[] = [];
  const report = (status: "observed" | "incomplete" | "rejected" | "achieved", reason: string | null) => ({
    schema: "nnanything.nn-code.symbol-candidate-evidence.v1", status, reason,
    context, groups, model, modelSelections, encoding: { width: 64, slots },
    trace: { backend: model === null ? "tsjs.symbol_candidate_evidence" : "tsjs.symbol_selector.unified-64",
      reads, stoppedAt: reason ?? (status === "achieved" ? "binding_verified" : "candidate_projection"),
      ...(model === null ? {} : {
        metadata: [...metadata.presence].map(([file, present]) => ({ file, present, contentObserved: metadata.texts.has(file) })),
        metadataFailure,
      }) },
  });
  const { repo, scopes, anchorFile, position, readFile } = input;
  const files = [...new Set((await Promise.all(scopes.map(scope => observeTsJsCallGraphScope(repo, scope)))).flat())].sort();
  if (!files.includes(anchorFile) || (readFile !== undefined && (!files.includes(readFile) || readFile === anchorFile))) {
    return report("rejected", "SOURCE_OUTSIDE_QUERY_SCOPE_OR_ALREADY_BOUND");
  }
  const read = async (file: string, source: "bound_anchor" | "explicit_probe" | "model") => {
    const data = await observeTsJsSymbolEvidenceFile({ repo, scope: scopes, file,
      ...(model === null ? {} : { receiveSource: (text: string) => sourceTexts.set(file, text) }),
      ...(source === "bound_anchor" ? { position } : {}) });
    const receiptRef = `${requestRef}:source:${reads.length}`;
    if (data.status === "observed") {
      if (model !== null && metadataFailure === null) metadataFailure = captureTsJsSymbolMetadata(repo, scopes, file, metadata);
      reads.push({ path: file, receiptRef, requestedBy: source, status: "read",
        textLength: data.lexicalIndex.textLength, lineCount: data.lexicalIndex.lineCount });
    } else {
      reads.push({ path: file, receiptRef, requestedBy: source, status: "failed", reason: data.reason });
    }
    return { data, receiptRef };
  };
  const source = await read(anchorFile, "bound_anchor");
  if (source.data.status !== "observed") return report("incomplete", source.data.reason);
  if (source.data.parseErrors.length > 0) return { ...report("incomplete", "ANCHOR_PARSE_ERROR"), parseErrors: source.data.parseErrors };
  const observedAnchor = source.data.lexicalIndex.anchor;
  if (!observedAnchor || observedAnchor.role === "unsupported") return report("incomplete", "ANCHOR_ROLE_UNSUPPORTED");
  const anchor = observedAnchor;
  const occurrence = { file: anchorFile, name: anchor.name, role: observedAnchor.role, span: anchor.span };
  const imports = source.data.lexicalIndex.imports.filter(item => item.localName === anchor.name);
  const importSpec = imports.length === 1 ? imports[0]! : null;
  const importTarget = importSpec === null ? null : resolveLexicalModuleSpecifier(anchorFile, importSpec.moduleSpecifierRaw, new Set(files));
  const importFile = importTarget?.kind === "resolved" ? importTarget.file : null;
  const common = positionFacts(anchor, importSpec);
  const fileFacts = (file: string): Facts => ({
    ...common, read_action: observed(true),
    already_observed_import_points_to_file: importFile !== null ? observed(file === importFile)
      : { missing: importSpec === null ? "unique_import_not_observed" : "module_path_unresolved" },
    unread_export_agreement: { missing: "file_contents_not_read" },
  });
  const options = () => files.filter(file => file !== anchorFile)
    .map(file => ({ candidateRef: randomUUID(), action: { kind: "read_file" as const, file }, ...project(fileFacts(file)) }));
  groups.push({ stage: "file", evidenceRefs: [source.receiptRef], candidates: [...options(), positionStop(common)] });

  const anchorSymbols = localPositionDeclarations(source.data, anchorFile, anchor.name);
  function identity(supplement: Awaited<ReturnType<typeof read>> | null) {
    const proposals = [
      ...anchorSymbols.map(declaration => ({ declaration, local: true, receiptRef: source.receiptRef })),
      ...(supplement?.data.status === "observed" ? supplement.data.symbols.map(declaration => ({
        declaration, local: false, receiptRef: supplement.receiptRef,
      })) : []),
    ].filter(({ declaration, local }) => declaration.name === (local ? occurrence.name : importSpec?.importedName ?? occurrence.name));
    const hypotheses = proposals.map(({ declaration, local, receiptRef }) => bindingCandidate(declaration, anchor, local,
      common, importFile, source.receiptRef === receiptRef ? [receiptRef] : [source.receiptRef, receiptRef]));
    const candidates = [...hypotheses, ...(supplement === null ? options() : []), positionStop(common)];
    groups.push({ stage: "identity", evidenceRefs: reads.map(receipt => receipt.receiptRef), candidates });
    return candidates;
  }
  const facts = { anchor: occurrence, observedImport: importSpec, enumeratedFiles: files };
  if (loaded === null) {
    const supplement = readFile === undefined ? null : await read(readFile, "explicit_probe");
    if (supplement && supplement.data.status !== "observed") return report("incomplete", supplement.data.reason);
    if (supplement?.data.status === "observed" && supplement.data.parseErrors.length > 0) {
      return { ...report("incomplete", "SUPPLEMENT_PARSE_ERROR"), parseErrors: supplement.data.parseErrors };
    }
    identity(supplement);
    return { ...report("observed", null), ...facts };
  }
  const { tensors } = loaded;
  let supplement: Awaited<ReturnType<typeof read>> | null = null;
  for (;;) {
    const candidates = identity(supplement);
    const { scores, selected: choice, reason } = scoreTsJsSymbolGroup(candidates, tensors);
    modelSelections.push({ groupIndex: groups.length - 1, scores, selected: choice?.action ?? null,
      candidateRef: choice?.candidateRef ?? null });
    if (!choice || choice.action.kind === "insufficient_evidence") {
      return { ...report("incomplete", reason ?? "SYMBOL_EVIDENCE_INSUFFICIENT"), ...facts };
    }
    if (choice.action.kind === "read_file") {
      supplement = await read(choice.action.file, "model");
      if (supplement.data.status !== "observed") return { ...report("incomplete", supplement.data.reason), ...facts };
      if (supplement.data.parseErrors.length > 0) return { ...report("incomplete", "SUPPLEMENT_PARSE_ERROR"), ...facts };
      continue;
    }
    const verification = confirmTsJsObservedSymbol({ root: repo, scopes, texts: sourceTexts,
      metadata, metadataFailure, anchor: occurrence, declaration: choice.action.declaration });
    return { ...report(verification.accepted ? "achieved" : "incomplete", verification.reason), ...facts, verification };
  }
}

export function canonicalTsJsEvidencePath(repo: string, path: string) {
  const file = repoRelative(repo, resolve(repo, path));
  return file && (isTypeScriptSourceName(file) || isJavaScriptSourceName(file)) ? file : null;
}
