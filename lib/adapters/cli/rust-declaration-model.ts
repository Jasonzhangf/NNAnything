import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  encodeUnifiedCandidateGroup, type Candidate, type DeclarationIdentity, type DeclarationRequest,
  type EncoderMissingMode, type EncoderResult, type StepContext,
} from "../../training/unified-encoder.js";
import {
  loadUnifiedModelPackageFromFile, MODEL_INCOMPATIBLE, RUST_DECLARATION_ENCODER_VERSION, UnifiedModelPackageError,
  RUST_DECLARATION_MODEL_ID, RUST_DECLARATION_FROZEN_VERSION, RUST_DECLARATION_TRAINED_VERSIONS,
  RUST_DECLARATION_DOC_ENCODER_VERSION, RUST_DECLARATION_DOC_FROZEN_VERSION, RUST_DECLARATION_DOC_TRAINED_VERSION,
  RUST_DECLARATION_MACRO_REPLAY_VERSION,
  RUST_DECLARATION_INNER_DOC_ENCODER_VERSION, RUST_DECLARATION_INNER_DOC_FROZEN_VERSION,
  RUST_DECLARATION_INNER_DOC_TRAINED_VERSION,
  RUST_DECLARATION_INNER_DOC_BALANCED_VERSION,
} from "../../training/unified-model-package.js";
import {
  loadFeatureThresholdsFromFile, loadMissingModeTableFromFile,
  UNIFIED_FEATURE_THRESHOLDS_SCHEMA, UNIFIED_MISSING_MODE_SCHEMA,
} from "../../training/unified-thresholds.js";
import { scoreTsJsSymbolGroup } from "./tsjs-symbol-candidate-evidence.js";
import {
  hasOrdinaryRustFunctionHeader, isOrdinaryRustItem, observeRustSource, otherFunctionHeader, rustIdentifierName,
  rustRootInventory, type RustTopLevelItem,
} from "./rust-source-observation.js";
import type { RustSymbolRecord } from "../../filters/rust-symbol-table-policy.js";

const skillRef = "rust:observe-declaration";
type Choice = "observe" | "RETURN" | "DEFER" | "judge=true" | "judge=false" | "judge=unknown";
type RustStepContext = StepContext<DeclarationRequest>;
type SyntaxSlot = Pick<EncoderMissingMode, "slotIndex" | "block" | "fieldRef"> & { value: boolean | AttributeShape };
type StepObservation = {
  receipt: string;
  slots: readonly SyntaxSlot[];
  declaration?: DeclarationIdentity;
  conflicts: readonly string[];
};

function observedAny(values: readonly (boolean | null)[], complete: boolean): boolean | null {
  if (values.includes(true)) return true;
  return complete && values.every(value => value === false) ? false : null;
}

type AttributeShape = 0 | 0.5 | 1 | null;

function attributeShape(attributes: RustTopLevelItem["declarationAttributes"], docStyle: "Inner" | "Outer"): AttributeShape {
  if (!attributes) return null;
  const { entries, complete } = attributes;
  if (entries.some(attribute => attribute.kind === "Normal"
    || attribute.style !== null && attribute.style !== docStyle)) return 1;
  if (!complete) return null;
  if (entries.length === 0) return 0;
  return entries.every(attribute => attribute.kind === "DocComment" && attribute.style === docStyle) ? 0.5 : null;
}

function itemAttributeShape(item: RustTopLevelItem | undefined): AttributeShape {
  return attributeShape(item?.declarationAttributes, "Outer");
}

function inventoryAttributeShape(items: readonly RustTopLevelItem[], complete: boolean): AttributeShape {
  const shapes = items.map(itemAttributeShape);
  if (shapes.includes(1)) return 1;
  if (!complete || shapes.includes(null)) return null;
  return shapes.includes(0.5) ? 0.5 : 0;
}

function isDocumentableRustItem(item: RustTopLevelItem): boolean {
  const attributes = itemAttributeShape(item);
  return hasOrdinaryRustFunctionHeader(item) && (attributes === 0 || attributes === 0.5);
}

function projectRustSyntax(row: EncoderResult, requested: DeclarationRequest, observation: StepObservation | null): EncoderResult {
  const vector = [...row.vector];
  const missingMode = [...row.missingMode];
  for (const { slotIndex, block, fieldRef, value } of observation?.slots ?? []) {
    vector[slotIndex] = value === null ? -1 : Number(value);
    if (value === null) missingMode.push({ slotIndex, block, fieldRef, reason: "observation_failed", fill: -1 });
  }
  const declaration = observation?.declaration;
  if (declaration) {
    vector[44] = 1;
    vector[45] = Number(declaration.name === requested.name);
    vector[46] = Number(declaration.kind === requested.kind);
    vector[47] = 0;
    vector[61] = Number(declaration.moduleRef === requested.moduleRef);
    vector[62] = -1;
    vector[63] = 0;
    missingMode.push({ slotIndex: 62, block: "G7", fieldRef: "x[62].matchingDeclaration", reason: "not_requested", fill: -1 });
  } else {
    for (const [slotIndex, block, fieldRef] of [
      [44, "G5", "x[44].visibleBinding"], [45, "G5", "x[45].matchingName"], [46, "G5", "x[46].matchingKind"],
      [61, "G7", "x[61].matchingModule"], [62, "G7", "x[62].matchingDeclaration"],
    ] as const) {
      missingMode.push({ slotIndex, block, fieldRef, reason: "not_requested", fill: -1 });
    }
  }
  return { ...row, vector, missingMode };
}

async function loadRustDeclarationPackage(file: string) {
  const loaded = await loadUnifiedModelPackageFromFile(file);
  const { route, version, encoderVersion, calibration, adoption, resources } = loaded.package;
  const supportedVersion = encoderVersion === RUST_DECLARATION_INNER_DOC_ENCODER_VERSION
    ? [RUST_DECLARATION_INNER_DOC_FROZEN_VERSION, RUST_DECLARATION_INNER_DOC_TRAINED_VERSION,
      RUST_DECLARATION_INNER_DOC_BALANCED_VERSION].includes(version)
    : encoderVersion === RUST_DECLARATION_DOC_ENCODER_VERSION
    ? [RUST_DECLARATION_DOC_FROZEN_VERSION, RUST_DECLARATION_DOC_TRAINED_VERSION,
      RUST_DECLARATION_MACRO_REPLAY_VERSION].includes(version)
    : encoderVersion === RUST_DECLARATION_ENCODER_VERSION
      && (version === RUST_DECLARATION_FROZEN_VERSION || RUST_DECLARATION_TRAINED_VERSIONS.includes(version));
  if (loaded.package.modelId !== RUST_DECLARATION_MODEL_ID || !supportedVersion
    || resources.thresholdsSchema !== UNIFIED_FEATURE_THRESHOLDS_SCHEMA || resources.missingModeSchema !== UNIFIED_MISSING_MODE_SCHEMA
    || route.domain !== "rust" || route.decisionKind !== "R" || calibration !== "uncalibrated" || adoption !== "not_applied") {
    throw new UnifiedModelPackageError(MODEL_INCOMPATIBLE, "expected a qualified Rust declaration package");
  }
  const [thresholds] = await Promise.all([
    loadFeatureThresholdsFromFile(loaded.resolvedResources.thresholdsPath, encoderVersion),
    loadMissingModeTableFromFile(loaded.resolvedResources.missingModeTablePath),
  ]).catch((error: unknown) => {
    throw new UnifiedModelPackageError(MODEL_INCOMPATIBLE, error instanceof Error ? error.message : "invalid Rust model resources");
  });
  if (thresholds.route !== "rust/R") throw new UnifiedModelPackageError(MODEL_INCOMPATIBLE, "Rust declaration thresholds use another route");
  return { model: { modelId: loaded.package.modelId, version, encoderVersion, route, packageRef: loaded.packagePath },
    thresholds, tensors: loaded.bind().tensors };
}

export async function runRustDeclarationModel(request: { repo: string; file: string; name: string }, packagePath: string) {
  const { repo, file } = request;
  const name = rustIdentifierName(request.name);
  const { model, thresholds, tensors } = await loadRustDeclarationPackage(packagePath);
  const captureRootAttributes = model.encoderVersion === RUST_DECLARATION_INNER_DOC_ENCODER_VERSION;
  const captureDeclarationAttributes = captureRootAttributes || model.encoderVersion === RUST_DECLARATION_DOC_ENCODER_VERSION;
  const eligibleItem = captureDeclarationAttributes ? isDocumentableRustItem : isOrdinaryRustItem;
  const requestRef = randomUUID();
  const goalRef = `${requestRef}:goal`;
  const requestedScope = JSON.stringify([file, ["crate"]]);
  const groups: { context: RustStepContext; rawScores: { candidateRef: string; score: number }[];
    syntax: StepObservation | null;
    vectors: ReturnType<typeof encodeUnifiedCandidateGroup>; selected: Choice | null; reason: string | null }[] = [];
  const outcomes: { symbol: string; selection: Choice | null; accepted: boolean; cause: string | null }[] = [];
  const anchors: RustSymbolRecord[] = [];
  let observation: Awaited<ReturnType<typeof observeRustSource>> | null = null;
  let covered = false;
  let terminal: Choice | null = null;
  let reasonCode: string | null = null;

  const requestedDeclaration = { declarationRef: null, moduleRef: requestedScope, name, role: "local" as const, kind: "function", evidenceRefs: [] };
  const context = {
    requestRef, route: { domain: "rust", decisionKind: "R" } as const, inputSchema: "nnanything.unified-step.v1" as const,
    goal: { goalRef, kind: "verify" as const, targetRef: JSON.stringify([file, name]), requestedDeclaration,
      satisfactionThreshold: { state: "known" as const, value: 100, evidenceRefs: [] }, constraints: [] },
    skills: [{ skillRef, skillKey: "rust:source-read", contractVersion: "1", semanticClass: "observe" as const,
      parameterSchema: { schemaVersion: "1", parameters: [] }, capabilities: [], effects: ["read_only" as const],
      executorRef: "rustc_ast_unpretty", ordering: "ordered" as const }],
    executionPolicy: { remainingBudget: { state: "known" as const, value: 1, evidenceRefs: [] },
      allowedEffects: ["read_only" as const], authorizationRevision: 0 },
    bindingEdges: [],
  };

  function choose(choices: Choice[], syntax: StepObservation | null) {
    const stepId = `${requestRef}:step:${groups.length}`;
    const receipt = syntax?.receipt ?? null;
    const declaration = syntax?.declaration;
    const binding: Candidate["bindingProjection"] = declaration && receipt ? {
      symbolRef: declaration.declarationRef, callSiteRef: null, role: "local", scopeRef: declaration.moduleRef, evidenceRefs: [receipt],
      declarationRefs: [declaration], bindingMode: "unbound",
      resolution: { status: "unresolved", reason: "not_requested", evidenceRefs: [receipt] },
    } : null;
    const evidence: StepContext["state"]["evidence"] = !receipt ? [] : [{ evidenceRef: receipt, typeStep: "syntax",
      scopeRef: binding?.scopeRef ?? requestedScope, observedRevision: 1, resultRef: binding?.symbolRef ?? null }];
    const candidates: Candidate[] = choices.map(choice => ({
      candidateRef: `${stepId}:${choice}`, goalRef, skillRef,
      candidateKind: choice.startsWith("judge=") ? "relation" : choice === "observe" ? "action" : "control",
      optionSemantics: choice, arguments: [], targetRef: binding?.symbolRef ?? file, bindingProjection: binding,
      edgeRef: null, parameterProjection: [], evidenceRefs: receipt ? [receipt] : [],
    }));
    const state: RustStepContext = { ...context, contextId: stepId, stepId,
      state: { stateRef: stepId, revision: receipt ? 1 : 0, objectRefs: binding ? [binding.symbolRef] : [file],
        facts: binding && receipt ? [{ factRef: binding.symbolRef, predicateRef: "rust:declaration-observed",
          value: { state: "known", value: binding.symbolRef, evidenceRefs: [receipt] }, evidence }] : [],
        evidence, conflicts: syntax?.conflicts ?? [] },
      action: { previousActionRef: receipt ? "rust:source-read" : null, receiptRef: receipt, outcome: receipt ? "success" : "none" },
      evaluation: { conditionStates: [], gaps: [] },
      missingProjections: [],
      bindingProjections: binding ? [binding] : [],
      candidateGroup: { candidateGroupRef: stepId, count: candidates.length, enumeration: "complete", candidates },
    };
    const vectors = encodeUnifiedCandidateGroup(state, thresholds).map(row => projectRustSyntax(row, requestedDeclaration, syntax));
    const decision = scoreTsJsSymbolGroup(vectors, tensors);
    const selected = candidates.find(item => item.candidateRef === decision.selected?.candidateRef)?.optionSemantics as Choice | undefined;
    groups.push({ context: state, syntax, rawScores: decision.scores, vectors, selected: selected ?? null, reason: decision.reason });
    if (decision.reason) reasonCode ??= decision.reason;
    return selected;
  }

  const first = choose(["observe", "RETURN"], null);
  if (first === "observe") {
    observation = await observeRustSource(repo, file, (source, receipt) => {
      const { crateHasAttributes, crateAttributes, topLevelItems, topLevelListComplete } = source.sourceLayout;
      const rootAttributeShape = captureRootAttributes ? attributeShape(crateAttributes, "Inner") : crateHasAttributes;
      const eligibleRoot = rootAttributeShape === false || rootAttributeShape === 0 || rootAttributeShape === 0.5;
      const rootAttributeUnresolved = captureRootAttributes ? !eligibleRoot : crateHasAttributes === true;
      const { rootSymbols, missingIdentity, closedScope } = rustRootInventory(source, eligibleItem, eligibleRoot);
      const fileSlots: SyntaxSlot[] = [
        { slotIndex: 14, block: "G1", fieldRef: "rust.top-level-item-attributes",
          value: captureDeclarationAttributes ? inventoryAttributeShape(topLevelItems, topLevelListComplete)
            : observedAny(topLevelItems.map(item => item.hasAttributes), topLevelListComplete) },
        { slotIndex: 15, block: "G1", fieldRef: "rust.crate-attributes", value: rootAttributeShape },
        { slotIndex: 31, block: "G3", fieldRef: "rust.top-level-non-function-item",
          value: observedAny(topLevelItems.map(item => item.kind === null ? null : item.kind !== "Fn"), topLevelListComplete) },
        { slotIndex: 42, block: "G5", fieldRef: "rust.macro-boundary",
          value: source.macroBoundaries.length > 0 ? true : topLevelListComplete ? false : null },
        { slotIndex: 55, block: "G6", fieldRef: "rust.top-level-other-function-header",
          value: observedAny(topLevelItems.map(item => item.kind === "Fn"
            ? otherFunctionHeader(item.functionHeaderFields) : item.kind === null ? null : false), topLevelListComplete) },
      ];
      const matches = rootSymbols.filter(symbol => rustIdentifierName(symbol.name) === name);
      const conflicting = matches.length > 1;
      const conflicts = conflicting ? matches.map(symbol => symbol.symbolId) : [];
      for (const symbol of matches) {
        const moduleRef = JSON.stringify([file, symbol.lexicalScope]);
        const item = topLevelItems.find(row => isDeepStrictEqual(row.span, symbol.declSpan));
        const itemShape = captureDeclarationAttributes ? itemAttributeShape(item) : item?.hasAttributes ?? null;
        const itemAttributeUnresolved = rootAttributeShape === 0.5
          ? itemShape === 1 || itemShape === null : item?.hasAttributes === true;
        const declaration = { declarationRef: symbol.symbolId, moduleRef, name: rustIdentifierName(symbol.name), role: "local" as const,
          kind: symbol.kind, evidenceRefs: [receipt] };
        const selection = choose(["judge=true", "judge=false", "judge=unknown"], { receipt, conflicts, declaration, slots: [
          ...fileSlots,
          { slotIndex: 23, block: "G2", fieldRef: "rust.current-item-attributes",
            value: itemShape },
          { slotIndex: 51, block: "G6", fieldRef: "rust.current-other-function-header",
            value: item?.kind === "Fn" ? otherFunctionHeader(item.functionHeaderFields) : null },
        ] });
        const supportedCandidate = closedScope && !conflicting && item !== undefined && eligibleItem(item) && symbol.kind === "function";
        const accepted = supportedCandidate && selection === "judge=true";
        const cause = supportedCandidate ? null : conflicting ? "RUST_SAME_SCOPE_DECLARATION_CONFLICT"
          : symbol.cfgConditional ? "RUST_CFG_ELIGIBILITY_UNRESOLVED"
          : missingIdentity ? "RUST_DECLARATION_INVENTORY_INCOMPLETE"
          : rootAttributeUnresolved || itemAttributeUnresolved ? "RUST_ATTRIBUTE_ELIGIBILITY_UNRESOLVED"
          : "RUST_DECLARATION_ELIGIBILITY_UNRESOLVED";
        outcomes.push({ symbol: symbol.symbolId, selection: selection ?? null, accepted, cause });
        if (accepted) anchors.push(symbol);
        else reasonCode ??= cause ?? "RUST_DECLARATION_UNCONFIRMED";
      }
      covered = closedScope && matches.length === anchors.length;
      if (!covered) reasonCode ??= missingIdentity ? "RUST_DECLARATION_INVENTORY_INCOMPLETE" : "RUST_SCOPE_UNASSESSED";
      terminal = choose(covered ? ["RETURN", "DEFER"] : ["DEFER"], { receipt, conflicts, slots: fileSlots }) ?? null;
    }, { captureDeclarationAttributes, captureRootAttributes });
    if (observation.status !== "observed") reasonCode = observation.reasonCode ?? "RUST_OBSERVATION_FAILED";
  } else {
    reasonCode ??= "RUST_MODEL_STOPPED_BEFORE_OBSERVATION";
  }
  const complete = covered && terminal === "RETURN" && observation?.status === "observed";
  const stopReason = complete ? null : reasonCode ?? "RUST_MODEL_DID_NOT_CONFIRM_COMPLETION";
  return { schema: "nnanything.nn-code.rust-declaration-model.v1", status: complete ? "achieved" : "incomplete",
    reasonCode: stopReason,
    outcome: complete ? anchors.length ? "witnessed_match" : "scope_exhausted_no_match" : null,
    model, request, declarations: complete ? anchors : [], coverage: { complete }, modelSelections: groups,
    trace: { requestRef, observation, outcomes, terminal, stoppedAt: stopReason ?? "verified_completion" } };
}
