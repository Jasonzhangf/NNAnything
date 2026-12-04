import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { RustSymbolRecord } from "../../filters/rust-symbol-table-policy.js";
import type { EncoderMissingMode } from "../../training/unified-encoder.js";
import {
  loadUnifiedModelPackageFromFile, MODEL_INCOMPATIBLE, RUST_CALL_RELATION_LEXICAL_ENCODER_VERSION,
  RUST_CALL_RELATION_PAIRED_VERSION, RUST_MODULE_LAYOUT_BALANCED_VERSION, RUST_PINNED_CALL_BALANCED_VERSION, RUST_PINNED_CALL_DIAGNOSTIC_VERSION,
  RUST_PINNED_CALL_ENCODER_VERSION, RUST_PINNED_CALL_FROZEN_VERSION, RUST_PINNED_CALL_MODEL_ID,
  RUST_PINNED_CALL_REFINED_VERSION, RUST_PINNED_CALL_STATE_DIAGNOSTIC_VERSION, RUST_PINNED_CALL_STATE_ENCODER_VERSION,
  RUST_PINNED_CALL_STATE_FROZEN_VERSION, RUST_PINNED_CALL_STATE_TRAINED_VERSION, RUST_PINNED_CALL_TRAINED_VERSION,
  rustCallRelationFrozenVersion, UnifiedModelPackageError,
} from "../../training/unified-model-package.js";
import {
  loadFeatureThresholdsFromFile, loadMissingModeTableFromFile, RUST_QUERY_THRESHOLD_BUCKETS,
  UNIFIED_FEATURE_THRESHOLDS_SCHEMA, UNIFIED_MISSING_MODE_SCHEMA,
} from "../../training/unified-thresholds.js";
import { makeTree, sourceRanges, type RustByteSpan } from "./rust-body-syntax.js";
import { projectRetainedRustCallBody } from "./rust-call-observation.js";
import {
  createRustCallRelationScorer, loadRustCallRelationModel, rustCallRelationOptions, verifyRetainedRustCall,
} from "./rust-call-relation.js";
import { bindRustModuleGitTree, type RustModuleBlob } from "./rust-module-git-tree.js";
import {
  createRustModuleLayoutScorer, decideRustModuleRoles, loadRustModuleLayoutModel, newRustModuleLayoutState,
  observeRustModuleRoot, readRustExternalModuleDeclaration,
} from "./rust-module-layout.js";
import { isOrdinaryRustItem, rustIdentifierName, rustRootInventory } from "./rust-source-observation.js";
import { scoreTsJsSymbolGroup } from "./tsjs-symbol-candidate-evidence.js";

type Position = { line: number; column: number };
type Request = { repository: string; revision: string; crateRoot: string; scope: readonly string[]; maxDepth: 2;
  entry: { name: string } | { position: Position } };
type PackagePaths = { composition: string | null; layout: string | null; calls: string | null };
type Root = Extract<Awaited<ReturnType<typeof observeRustModuleRoot>>, { syntax: unknown }>;
type Body = ReturnType<typeof projectRetainedRustCallBody>;
type Call = Body["candidates"][number];
type Blob = Extract<RustModuleBlob, { state: "blob_observed" }>;
type Operation = Parameters<typeof bindRustModuleGitTree>[2][number];
type Span = Pick<RustByteSpan, "startByte" | "endByte">;
type Edge = { depth: 1 | 2; source: string; target: RustSymbolRecord; call: Call;
  caller: NonNullable<Body["caller"]>; targetSpan: Span; sourceReceipt: string; targetReceipt: string; decision: string };
type Observation = { file: string; role: "root" | "flat" | "directory"; state: RustModuleBlob["state"];
  blob: string | null; receipt: string; bytes: number | null; operations: Operation[] };
type Action = typeof actions[number];
type Stage = typeof stages[number];
type Proposal = { action: Action; ref?: string; facts?: readonly number[] };

const schema = "nnanything.nn-code.rust-pinned-call.v1";
const actions = ["choose_module", "parse_target", "inspect_inner", "RETURN", "DEFER", "judge_imported", "judge_local", "judge_unknown"] as const;
const stages = ["module_choice", "target_parse", "first_edge", "inner_inspect", "terminal"] as const;
const groupLimit = 10;
const pathLimit = 3;
const astLimit = 2;
const defer = { action: "DEFER" } as const;
const unknown = { action: "judge_unknown" } as const;
const reasonDeferred = "RUST_PINNED_CALL_MODEL_DEFERRED";
const reasonBudget = "RUST_PINNED_CALL_BUDGET_EXHAUSTED";
const reasonUnverified = "RUST_PINNED_CALL_PROPOSAL_UNVERIFIED";
const missingFields = [[23, "G2", "scopeCoverage"], [24, "G3", "moduleLayout"], [27, "G3", "frontier"]] as const;
const missingEntries = missingFields.map(([slotIndex, block, caseRef]) => ({ slotIndex, block, caseRef, fill: -1, reason: "not_requested" }));
const ident = "(?:r#)?[_\\p{XID_Start}][_\\p{XID_Continue}]*";
const simpleUse = new RegExp("^use\\s+(" + ident + ")\\s*::\\s*(" + ident + ")(?:\\s+as\\s+(" + ident + "))?\\s*;$", "du");
const functionName = new RegExp("^(?:pub(?:\\s*\\([^)]*\\))?\\s+)?fn\\s+(" + ident + ")", "du");

export async function loadRustPinnedCallModel(path: string) {
  const loaded = await loadUnifiedModelPackageFromFile(path);
  const { modelId, encoderVersion, version, route, calibration, adoption, resources } = loaded.package;
  const sharedState = encoderVersion === RUST_PINNED_CALL_STATE_ENCODER_VERSION;
  const diagnostic = version === (sharedState ? RUST_PINNED_CALL_STATE_DIAGNOSTIC_VERSION : RUST_PINNED_CALL_DIAGNOSTIC_VERSION);
  const admitted = sharedState ? [RUST_PINNED_CALL_STATE_FROZEN_VERSION, RUST_PINNED_CALL_STATE_TRAINED_VERSION].includes(version)
    : [RUST_PINNED_CALL_FROZEN_VERSION, RUST_PINNED_CALL_TRAINED_VERSION,
      RUST_PINNED_CALL_BALANCED_VERSION, RUST_PINNED_CALL_REFINED_VERSION].includes(version);
  if (modelId !== RUST_PINNED_CALL_MODEL_ID || !(sharedState || encoderVersion === RUST_PINNED_CALL_ENCODER_VERSION)
    || !(diagnostic || admitted)
    || route.domain !== "rust" || route.decisionKind !== "R"
    || calibration !== "uncalibrated" || adoption !== "not_applied"
    || resources.thresholdsSchema !== UNIFIED_FEATURE_THRESHOLDS_SCHEMA || resources.missingModeSchema !== UNIFIED_MISSING_MODE_SCHEMA) {
    throw new UnifiedModelPackageError(MODEL_INCOMPATIBLE, "incompatible pinned Rust call model");
  }
  await requireRustPinnedCallResources(loaded.resolvedResources.thresholdsPath, loaded.resolvedResources.missingModeTablePath, encoderVersion);
  return { model: { modelId, encoderVersion, version, route, packageRef: loaded.packagePath, diagnostic },
    tensors: loaded.bind().tensors };
}

export async function requireRustPinnedCallResources(thresholdsPath: string, missingPath: string, encoderVersion = RUST_PINNED_CALL_ENCODER_VERSION) {
  const [thresholds, missing] = await Promise.all([
    loadFeatureThresholdsFromFile(thresholdsPath, encoderVersion),
    loadMissingModeTableFromFile(missingPath),
  ]).catch((error: unknown) => {
    throw new UnifiedModelPackageError(MODEL_INCOMPATIBLE, error instanceof Error ? error.message : "invalid pinned Rust call resources");
  });
  if (thresholds.route !== "rust/R" || !isDeepStrictEqual(thresholds.buckets, RUST_QUERY_THRESHOLD_BUCKETS)
    || !isDeepStrictEqual(missing.entries, missingEntries)) {
    throw new UnifiedModelPackageError(MODEL_INCOMPATIBLE, "incompatible pinned Rust call resources");
  }
}

function readUse(bytes: Buffer, root: Root, index: number) {
  const span = sourceRanges(bytes).range(makeTree(root.lines, index));
  if (!span) return null;
  const text = bytes.subarray(span.startByte, span.endByte).toString("utf8");
  const match = simpleUse.exec(text);
  if (!match) return null;
  const token = (part: number) => {
    const [start, end] = match.indices?.[part] ?? [];
    if (start === undefined || end === undefined) return null;
    return { spelling: match[part]!, span: { startByte: span.startByte + Buffer.byteLength(text.slice(0, start)),
      endByte: span.startByte + Buffer.byteLength(text.slice(0, end)) } };
  };
  return { span, module: token(1)!, target: token(2)!, alias: token(3) };
}

function locatedName(symbol: RustSymbolRecord, bytes: Buffer) {
  const ranges = sourceRanges(bytes);
  const declaration = symbol.declSpan;
  const start = ranges.point(declaration.startLine, declaration.startCol);
  const end = ranges.point(declaration.endLine, declaration.endCol);
  if (start === undefined || end === undefined) return null;
  const fragment = bytes.subarray(start, end).toString("utf8");
  const match = functionName.exec(fragment);
  const indices = match?.indices?.[1];
  if (!match || !indices || rustIdentifierName(match[1]!) !== rustIdentifierName(symbol.name)) return null;
  const prefix = fragment.slice(0, indices[0]);
  const lines = prefix.split("\n");
  const startLine = declaration.startLine + lines.length - 1;
  const startCol = Array.from(lines.at(-1)!).length + (lines.length === 1 ? declaration.startCol : 1);
  const nameSpan = { startLine, startCol, endLine: startLine, endCol: startCol + Array.from(match[1]!).length };
  const span = { ...nameSpan, startByte: start + Buffer.byteLength(prefix), endByte: start + Buffer.byteLength(fragment.slice(0, indices[1])) };
  return { span, symbol: { ...symbol, nameSpan, nameSpanSource: "retained_function_header" } };
}

function visibleFromParent(symbol: RustSymbolRecord, bytes: Buffer) {
  if (symbol.visibility === "pub") return true;
  if (symbol.visibility !== "pub(restricted)") return false;
  const start = sourceRanges(bytes).point(symbol.declSpan.startLine, symbol.declSpan.startCol);
  return start !== undefined && /^pub\s*\(\s*(?:in\s+)?(?:crate|super)\s*\)\s+fn\b/u.test(bytes.subarray(start).toString("utf8"));
}

function inventory(root: Root) {
  return rustRootInventory(root.syntax).rootSymbols.filter(symbol => symbol.kind === "function");
}

export function rejectRustPinnedCall(request: unknown, reasonCode: string, stoppedAt: "request" | "model_load") {
  return { schema, request, status: "rejected", reasonCode, model: null, edges: [], modelSelections: [],
    trace: { requestRef: randomUUID(), stoppedAt, tree: null, observations: [], astObservations: [], verifications: [] } };
}

export async function runRustPinnedCall(request: Request, paths: PackagePaths, captureSource = false) {
  if (!paths.composition || !paths.layout || !paths.calls) return rejectRustPinnedCall(request, "MODEL_PACKAGE_REQUIRED", "model_load");
  const loaded = await Promise.all([loadRustPinnedCallModel(paths.composition), loadRustModuleLayoutModel(paths.layout),
    loadRustCallRelationModel(paths.calls)]).catch((error: unknown) => {
    if (error instanceof UnifiedModelPackageError) return error;
    throw error;
  });
  if (loaded instanceof UnifiedModelPackageError) {
    return rejectRustPinnedCall(request, typeof loaded.detail.resource === "string" ? MODEL_INCOMPATIBLE : loaded.code, "model_load");
  }
  const [composition, layoutModel, callModel] = loaded;
  const sharedState = composition.model.encoderVersion === RUST_PINNED_CALL_STATE_ENCODER_VERSION;
  if (layoutModel.model.version !== RUST_MODULE_LAYOUT_BALANCED_VERSION
    || callModel.model.encoderVersion !== RUST_CALL_RELATION_LEXICAL_ENCODER_VERSION
    || !isDeepStrictEqual(callModel.thresholds.buckets, RUST_QUERY_THRESHOLD_BUCKETS)
    || (callModel.model.version !== RUST_CALL_RELATION_PAIRED_VERSION
      && !(!sharedState && composition.model.diagnostic && callModel.model.version === rustCallRelationFrozenVersion(callModel.model.encoderVersion)))) {
    return rejectRustPinnedCall(request, MODEL_INCOMPATIBLE, "model_load");
  }

  const requestRef = randomUUID();
  const moduleScorer = createRustModuleLayoutScorer(layoutModel, requestRef + ":layout");
  const roleStatus = newRustModuleLayoutState();
  const observations: Observation[] = [];
  const astObservations: { file: string; receipt: string; selectedBy: string; sourceLayout: Root["syntax"]["sourceLayout"] | null;
    reason: string | null }[] = [];
  const operations: Operation[] = [];
  const retained = new Map<string, { blob: Blob; receipt: string }>();
  const edges: Edge[] = [];
  const modelSelections: { stepRef: string; stage: Stage;
    vectors: { candidateRef: string; vector: number[]; missingMode: EncoderMissingMode[] }[];
    rawScores: { candidateRef: string; score: number }[]; selected: string | null; reason: string | null }[] = [];
  const verifications: { decision: string; candidate: string; accepted: boolean; reason: string | null }[] = [];
  let innerScorer: ReturnType<typeof createRustCallRelationScorer> | null = null;
  let tree: string | null = null;
  let layoutState = -1;
  let coverage = -1;
  let frontier = -1;
  let rootFacts: object | null = null;
  let targetFacts: object | null = null;
  let innerFacts: Body | null = null;
  let layoutResult: Awaited<ReturnType<typeof decideRustModuleRoles>> | null = null;
  const groups = () => moduleScorer.modelSelections.length + modelSelections.length + (innerScorer?.modelSelections.length ?? 0);

  function finish(stoppedAt: string, reasonCode: string | null) {
    return { schema, request, status: reasonCode === null ? "achieved" : "incomplete", reasonCode, edges,
      coverage: { complete: reasonCode === null, transitiveCoverage: "unassessed", depthLimit: request.maxDepth,
        depthLimited: edges.length === request.maxDepth, gaps: reasonCode === null ? [] : [reasonCode] },
      model: composition.model, models: { layout: layoutModel.model, calls: callModel.model },
      modelSelections, moduleSelections: moduleScorer.modelSelections, innerSelections: innerScorer?.modelSelections ?? [],
      trace: { requestRef, stoppedAt, tree, observations, astObservations, verifications, roleStatus, layoutResult,
        ...(captureSource ? { retainedSources: [...retained].map(([file, { blob, receipt }]) =>
          ({ file, oid: blob.blob, receipt, sourceBase64: blob.bytes.toString("base64") })) } : {}),
        repositoryBinding: operations, rootFacts, targetFacts, innerFacts, resources: { paths: observations.length,
          ast: astObservations.length, groups: groups(), limits: { paths: pathLimit, ast: astLimit, groups: groupLimit } } } };
  }

  function choose(stage: Stage, proposals: readonly Proposal[], moduleComparison?: number) {
    const remaining = groupLimit - groups();
    const stepRef = requestRef + ":composition:" + modelSelections.length;
    if (remaining <= 0) return { proposal: null, reason: reasonBudget, stepRef };
    const vectors = proposals.map(proposal => {
      const vector = Array<number>(64).fill(0);
      vector[actions.indexOf(proposal.action)] = 1;
      vector[8 + stages.indexOf(stage)] = 1;
      vector.splice(16, 7, ...(proposal.facts ?? [0, 0, 0, 0, 0, 0, 0]));
      if (sharedState && moduleComparison !== undefined) vector[16] = moduleComparison === 1 ? 0.5 : -0.5;
      vector.splice(23, 5, coverage, layoutState, edges.length / 2, remaining / groupLimit, frontier);
      const missingMode = missingFields.flatMap(([slotIndex, block, fieldRef]): EncoderMissingMode[] =>
        vector[slotIndex] === -1 ? [{ slotIndex, block, fieldRef, fill: -1, reason: "not_requested" }] : []);
      return { candidateRef: proposal.ref ?? proposal.action, vector, missingMode };
    });
    const result = scoreTsJsSymbolGroup(vectors, composition.tensors);
    const selection = result.selected?.candidateRef ?? null;
    const proposal = proposals.find(option => (option.ref ?? option.action) === selection) ?? null;
    modelSelections.push({ stepRef, stage, vectors, rawScores: result.scores, selected: selection, reason: result.reason });
    return { proposal, reason: result.reason ?? reasonDeferred, stepRef };
  }

  const begin = moduleScorer.choose("root", ["observe_root", "DEFER"], roleStatus, false);
  if (begin.selected !== "observe_root") return finish("root_select", begin.reason ?? reasonDeferred);
  const view = await bindRustModuleGitTree(request.repository, request.revision, operations);
  if (view.reason) return finish("repository", view.reason);
  tree = view.tree;
  async function read(role: Observation["role"], file: string, receipt: string) {
    if (observations.length >= pathLimit) return { state: "read_limited" } as const;
    const blob = await view.inspect!(file);
    if (blob.state === "blob_observed") retained.set(file, { blob, receipt });
    observations.push({ file, role, receipt, state: blob.state, blob: blob.blob ?? null,
      bytes: blob.size ?? null, operations: operations.splice(0) });
    return blob;
  }
  async function observe(file: string, retainedBlob: { blob: Blob; receipt: string }, selectedBy: string) {
    if (astObservations.length >= astLimit) return { reason: reasonBudget } as const;
    const result = await observeRustModuleRoot(retainedBlob.blob.bytes, file);
    astObservations.push({ file, receipt: retainedBlob.receipt, selectedBy,
      sourceLayout: "syntax" in result ? result.syntax.sourceLayout : null, reason: ("reason" in result ? result.reason : null) ?? null });
    return result;
  }

  const rootBlob = await read("root", request.crateRoot, begin.stepRef);
  if (rootBlob.state !== "blob_observed") return finish("root_read", "RUST_MODULE_ROOT_UNAVAILABLE");
  const root = await observe(request.crateRoot, { blob: rootBlob, receipt: begin.stepRef }, begin.stepRef);
  if ("reason" in root) return finish("root_ast", root.reason!);
  const items = root.syntax.sourceLayout.topLevelItems;
  const modules = items.filter(item => item.kind === "Mod");
  const uses = items.map((item, index) => item.kind === "Use" ? index : -1).filter(index => index >= 0);
  const shape = modules.length === 1 && uses.length === 1
    && items.every(item => item.kind === "Mod" || item.kind === "Use" || isOrdinaryRustItem(item));
  const modName = rustIdentifierName(modules[0]?.name ?? "");
  const use = uses.length === 1 ? readUse(rootBlob.bytes, root, uses[0]!) : null;
  const module = modName ? readRustExternalModuleDeclaration(rootBlob.bytes, root, modName) : null;
  rootFacts = { use, module, caller: null, calls: [] };
  if (!shape || !use || !module || "reason" in module) {
    return finish("root_scope", module?.reason ?? "RUST_PINNED_CALL_ROOT_SCOPE_UNASSESSED");
  }

  const entry = request.entry;
  const roots = inventory(root);
  const candidates = "name" in entry ? roots.filter(symbol => rustIdentifierName(symbol.name) === rustIdentifierName(entry.name))
    : roots.filter(symbol => {
      const { line, column } = entry.position;
      const p = sourceRanges(rootBlob.bytes).point(line, column);
      const ranges = sourceRanges(rootBlob.bytes);
      const start = ranges.point(symbol.declSpan.startLine, symbol.declSpan.startCol);
      const end = ranges.point(symbol.declSpan.endLine, symbol.declSpan.endCol);
      return p !== undefined && start !== undefined && end !== undefined && start <= p && p < end;
    });
  if (candidates.length !== 1) return finish("root_entry", "RUST_PINNED_CALL_ENTRY_UNRESOLVED");
  const body = projectRetainedRustCallBody(root.syntax, rootBlob.bytes, root.lines, candidates[0]!, begin.stepRef);
  rootFacts = { use, module: module.declaration, body };
  if (!body.caller || body.bodyCoverage !== "complete") {
    return finish("root_body", body.reasonCode ?? "RUST_PINNED_CALL_ROOT_SCOPE_UNASSESSED");
  }

  const spelling = rustIdentifierName((use.alias ?? use.target).spelling);
  const aliasCalls = body.candidates.filter(call => rustIdentifierName(call.calleeSpelling) === spelling);
  const occurrences = "position" in entry ? body.candidates.filter(call => call.calleePathSpan.startLine === entry.position.line
      && call.calleePathSpan.startCol === entry.position.column)
    : aliasCalls.length ? aliasCalls : body.candidates;
  if (occurrences.length !== 1) return finish("root_call", occurrences.length ? "RUST_PINNED_CALL_OCCURRENCE_AMBIGUOUS"
    : "RUST_PINNED_CALL_OCCURRENCE_NOT_OBSERVED");
  const call = occurrences[0]!;
  const callName = rustIdentifierName(call.calleeSpelling);
  const moduleMatch = Number(rustIdentifierName(use.module.spelling) === modName);
  const bindings = call.bindings.filter(binding => rustIdentifierName(binding.spelling) === callName);
  const patterns = bindings.filter(binding => binding.kind === "pattern").length;
  const hasBinding = Number(bindings.length > 0);
  frontier = 1;
  const moduleDecision = choose("module_choice", [{ action: "choose_module",
    ref: "module@" + module.declaration.nameSpan.startByte, facts: [moduleMatch, 0, 0, 0, patterns / (patterns + 1), hasBinding, 0] }, defer], moduleMatch);
  if (moduleDecision.proposal?.action !== "choose_module") return finish("module_choice", moduleDecision.reason);
  if (moduleMatch !== 1) return finish("module_verification", reasonUnverified);
  layoutResult = await decideRustModuleRoles(request.crateRoot, modName, request.scope, roleStatus, moduleScorer.choose, read);
  const layout = layoutResult.proposal;
  const file = layout === "unique_flat" ? layoutResult.paths.flat : layout === "unique_directory" ? layoutResult.paths.directory : null;
  const target = file === null ? undefined : retained.get(file);
  layoutState = Number(layoutResult.valid && target !== undefined);
  if (!file || !target || !layoutResult.valid) return finish("module_layout", layoutResult.reason ?? reasonUnverified);

  const parse = choose("target_parse", [{ action: "parse_target", ref: "parse@" + file }, defer]);
  if (parse.proposal?.action !== "parse_target") return finish("target_parse_select", parse.reason);
  const targetAst = await observe(file, target, parse.stepRef);
  if (!targetAst.syntax || !rustRootInventory(targetAst.syntax).closedScope) {
    coverage = 0;
    choose("first_edge", [unknown, defer]);
    return finish("target_ast", targetAst.reason ?? "RUST_PINNED_CALL_TARGET_SCOPE_UNASSESSED");
  }

  const symbols = inventory(targetAst);
  const importName = rustIdentifierName(use.target.spelling);
  const imported = symbols.flatMap(symbol => {
    const selectedName = locatedName(symbol, target.blob.bytes);
    return selectedName ? [{ ...selectedName, ref: "imported@" + file + ":" + selectedName.span.startByte + ":" + selectedName.span.endByte }] : [];
  });
  const local = bindings.map(binding => {
    const endByte = binding.bindingSpan.endByte;
    const startByte = endByte - Buffer.byteLength(binding.spelling);
    return { binding, span: { startByte, endByte }, ref: "local@" + request.crateRoot + ":" + startByte + ":" + endByte };
  });
  const sameFile = roots.filter(symbol => rustIdentifierName(symbol.name) === callName).flatMap(symbol => {
    const located = locatedName(symbol, rootBlob.bytes);
    return located ? [{ binding: null, span: located.span, ref: "local@" + request.crateRoot + ":" + located.span.startByte + ":" + located.span.endByte }] : [];
  });
  targetFacts = { file, receipt: target.receipt, symbols, local: [...local, ...sameFile] };
  const matches = imported.filter(candidate => rustIdentifierName(candidate.symbol.name) === importName);
  coverage = Number(matches.length === 1 && imported.length === symbols.length);
  frontier = Number(coverage === 0);
  const first = choose("first_edge", [
    ...imported.map(({ ref, symbol }): Proposal => ({ action: "judge_imported", ref,
      facts: [moduleMatch, Number(rustIdentifierName(symbol.name) === importName), Number(callName === spelling), 1,
        patterns / (patterns + 1), hasBinding, Number(symbol.visibility !== "private")] })),
    ...[...local, ...sameFile].map(({ ref }): Proposal => ({ action: "judge_local", ref,
      facts: [0, 0, 1, 0, patterns / (patterns + 1), hasBinding, 0] })),
    unknown, defer,
  ]);
  if (first.proposal?.action === "judge_local") {
    const binding = local.at(-1);
    const accepted = binding !== undefined && binding.ref === first.proposal.ref;
    const reason = accepted ? "RUST_PINNED_CALL_LOCAL_BINDING" : reasonUnverified;
    verifications.push({ decision: first.stepRef, candidate: first.proposal.ref!, accepted, reason });
    return finish("first_edge", reason);
  }
  if (first.proposal?.action !== "judge_imported") return finish("first_edge", first.reason);
  const selected = imported.find(candidate => candidate.ref === first.proposal?.ref)!;
  const proved = coverage === 1 && matches[0] === selected && callName === spelling && bindings.length === 0 && sameFile.length === 0
    && visibleFromParent(selected.symbol, target.blob.bytes);
  verifications.push({ decision: first.stepRef, candidate: selected.ref, accepted: proved, reason: proved ? null : reasonUnverified });
  if (!proved) return finish("first_edge", reasonUnverified);
  edges.push({ depth: 1, source: request.crateRoot, caller: body.caller, target: selected.symbol, targetSpan: selected.span,
    call, sourceReceipt: begin.stepRef, targetReceipt: target.receipt, decision: first.stepRef });

  coverage = -1;
  frontier = 1;
  const inspect = choose("inner_inspect", [{ action: "inspect_inner", ref: "inspect@" + selected.ref }, defer]);
  if (inspect.proposal?.action !== "inspect_inner") return finish("inner_select", inspect.reason);
  innerFacts = projectRetainedRustCallBody(targetAst.syntax, target.blob.bytes, targetAst.lines, selected.symbol, target.receipt);
  if (innerFacts.bodyCoverage !== "complete" || !innerFacts.caller || innerFacts.candidates.length !== 1) {
    return finish("inner_observe", innerFacts.reasonCode ?? "RUST_PINNED_CALL_INNER_OCCURRENCE_UNRESOLVED");
  }
  const innerCall = innerFacts.candidates[0]!;
  const innerTargets = imported.filter(candidate => rustIdentifierName(candidate.symbol.name) === rustIdentifierName(innerCall.calleeSpelling));
  if (innerTargets.length !== 1) return finish("inner_target", "RUST_PINNED_CALL_INNER_TARGET_UNRESOLVED");
  if (groups() >= groupLimit) return finish("inner_score", reasonBudget);
  const innerTarget = innerTargets[0]!;
  innerScorer = createRustCallRelationScorer(file, requestRef + ":inner", callModel, () => 0);
  const targetRef = { ref: innerTarget.ref, symbol: innerTarget.symbol, sourceReceipt: target.receipt };
  const occurrence = file + ":" + innerCall.calleePathSpan.startByte;
  const decision = innerScorer.choose(rustCallRelationOptions, occurrence,
    { receipt: target.receipt, outcome: "success", gaps: [], observationRef: inspect.stepRef }, { call: innerCall, target: targetRef });
  const verification = verifyRetainedRustCall(innerFacts, innerCall, targetRef, target.receipt, decision.selected);
  const accepted = verification.accepted && decision.selected === "judge=true";
  const reason = accepted ? null : decision.reason ?? (decision.selected === "judge=unknown" ? reasonDeferred : reasonUnverified);
  verifications.push({ decision: decision.stepId, candidate: innerTarget.ref, accepted, reason });
  if (!accepted) return finish("inner_edge", reason!);
  edges.push({ depth: 2, source: file, caller: innerFacts.caller, target: innerTarget.symbol, targetSpan: innerTarget.span,
    call: innerCall, sourceReceipt: target.receipt, targetReceipt: target.receipt, decision: decision.stepId });

  coverage = 1;
  frontier = 0;
  const terminal = choose("terminal", [{ action: "RETURN" }, defer]);
  return finish("terminal", terminal.proposal?.action === "RETURN" ? null : terminal.reason);
}
