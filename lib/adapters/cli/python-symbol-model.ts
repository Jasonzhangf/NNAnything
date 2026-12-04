import { encodeNamedDeclarationAction, type NamedDeclarationActionKind } from "../../training/tsjs-named-declaration-encoder.js";
import {
  loadUnifiedModelPackageFromFile, MODEL_INCOMPATIBLE, PYTHON_SYMBOL_ENCODER_VERSION, PYTHON_SYMBOL_MODEL_ID,
  PYTHON_SYMBOL_FROZEN_VERSION, PYTHON_SYMBOL_CONTEXT_ENCODER_VERSION, PYTHON_SYMBOL_CONTEXT_FROZEN_VERSION,
  PYTHON_SYMBOL_CONTEXT_MODEL_ID, PYTHON_SYMBOL_CONTEXT_ORDER_REPLAY_VERSION, PYTHON_SYMBOL_CONTEXT_TRAINED_VERSION,
  UnifiedModelPackageError,
} from "../../training/unified-model-package.js";
import {
  loadFeatureThresholdsFromFile, loadMissingModeTableFromFile, UNIFIED_FEATURE_THRESHOLDS_SCHEMA, UNIFIED_MISSING_MODE_SCHEMA,
} from "../../training/unified-thresholds.js";
import { scoreTsJsSymbolGroup } from "./tsjs-symbol-candidate-evidence.js";
import {
  createPythonSourceSession, projectPythonSymbols, pythonCoordinates,
  type ObservedPythonSource, type PythonSymbolRequest, type PythonOccurrenceRef, type PythonSourceSession,
} from "./python-symbol-observation.js";
import { normalizePythonQueryName, verifyPythonSymbols } from "./python-symbol-verifier.js";

type Action =
  | { kind: "read_next_page"; file: string }
  | { kind: "verify_declarations"; receiptRef: string; proposals: readonly PythonOccurrenceRef[] }
  | { kind: "finish"; outcome: "witnessed_match" | "scope_exhausted_no_match" }
  | { kind: "verify_binding"; proposal: PythonOccurrenceRef }
  | { kind: "insufficient_evidence" };
type Candidate = {
  candidateRef: string;
  action: Action;
  vector: number[];
  missingMode: readonly { slot: number; field: string; reason: string }[];
};

export async function loadPythonSymbolModel(path: string) {
  const loaded = await loadUnifiedModelPackageFromFile(path);
  const { modelId, version, encoderVersion, route, calibration, adoption, resources } = loaded.package;
  const legacy = modelId === PYTHON_SYMBOL_MODEL_ID && encoderVersion === PYTHON_SYMBOL_ENCODER_VERSION
    && version === PYTHON_SYMBOL_FROZEN_VERSION;
  const contextual = modelId === PYTHON_SYMBOL_CONTEXT_MODEL_ID && encoderVersion === PYTHON_SYMBOL_CONTEXT_ENCODER_VERSION
    && (version === PYTHON_SYMBOL_CONTEXT_FROZEN_VERSION || version === PYTHON_SYMBOL_CONTEXT_TRAINED_VERSION
      || version === PYTHON_SYMBOL_CONTEXT_ORDER_REPLAY_VERSION);
  if ((!legacy && !contextual) || route.domain !== "python" || route.decisionKind !== "R"
    || calibration !== "uncalibrated" || adoption !== "not_applied"
    || resources.thresholdsSchema !== UNIFIED_FEATURE_THRESHOLDS_SCHEMA || resources.missingModeSchema !== UNIFIED_MISSING_MODE_SCHEMA) {
    throw new UnifiedModelPackageError(MODEL_INCOMPATIBLE, "expected a compatible dedicated Python symbols candidate");
  }
  const { thresholdsPath, missingModeTablePath } = loaded.resolvedResources;
  try {
    const [thresholds] = await Promise.all([
      loadFeatureThresholdsFromFile(thresholdsPath), loadMissingModeTableFromFile(missingModeTablePath),
    ]);
    if (thresholds.route !== "python/R") throw new TypeError("Python symbol thresholds use another route");
  } catch (error) {
    throw new UnifiedModelPackageError(MODEL_INCOMPATIBLE,
      error instanceof Error ? error.message : "Python symbol resources could not be loaded");
  }
  return { model: { modelId, version, encoderVersion, route, packageRef: loaded.packagePath }, tensors: loaded.bind().tensors };
}

function observedCensusGap(source: ObservedPythonSource, name: string) {
  const { facts } = source;
  return facts.gaps.some(gap => gap.kind === "wildcard_import" || gap.names?.includes(name))
    || facts.occurrences.some(occurrence => occurrence.name === name && !["read", "delete"].includes(occurrence.kind)
      && !["module", "function"].includes(facts.scopes[occurrence.scope]!.kind));
}

export async function runPythonSymbolModel(request: PythonSymbolRequest, packagePath: string,
  options?: { session: PythonSourceSession; requiredVersion: string; deferFreshness?: boolean;
    loaded?: Awaited<ReturnType<typeof loadPythonSymbolModel>> }) {
  const { query, mode } = request;
  const session = options?.session ?? await createPythonSourceSession(request);
  const schema = "nnanything.nn-code.python-symbol-model.v1";
  const traceBase = { backend: "python.symbol_selector.unified-64", coordinateSystem: pythonCoordinates };
  if (!session) return { schema, status: "rejected", reasonCode: "PYTHON_SYMBOL_REQUEST_INVALID",
    query, mode, trace: { ...traceBase, stoppedAt: "request" }, modelSelections: [] };

  const { model, tensors } = options?.loaded ?? await loadPythonSymbolModel(packagePath);
  if (options !== undefined && model.version !== options.requiredVersion) {
    throw new UnifiedModelPackageError(MODEL_INCOMPATIBLE, "Python alias queries require the qualified local binder package");
  }
  const { requestRef, receipts, retained } = session;
  const reads: { file: string; origin: "model" | "bound_anchor" | "retained_anchor" }[] = [];
  const groups: Candidate[][] = [];
  const verifications: {
    file: string; receiptRef: string; claims: readonly PythonOccurrenceRef[];
    accepted: readonly boolean[]; complete: boolean; reason: string | null;
  }[] = [];
  const modelSelections: { groupIndex: number; scores: { candidateRef: string; score: number }[];
    candidateRef: string | null; selected: Action | null }[] = [];
  const freshness: Awaited<ReturnType<typeof session.freshness>>[] = [];
  const checked = new Set<string>();
  const closed = new Set<string>();
  const verified: PythonOccurrenceRef[] = [];
  const gaps = new Set<string>();
  let outcome: "witnessed_match" | "scope_exhausted_no_match" | "binding_verified" | null = null;
  let reason: string | null = null;
  let anchor: PythonOccurrenceRef | null = null;

  const candidate = (action: Action, vector: number[], missingMode: Candidate["missingMode"] = []): Candidate => ({
    action, vector, missingMode, candidateRef: JSON.stringify([requestRef, groups.length, action.kind,
      action.kind === "verify_binding" ? action.proposal.occurrence.id : null]),
  });
  function select(candidates: Candidate[]) {
    const groupIndex = groups.push(candidates) - 1;
    const scored = scoreTsJsSymbolGroup(candidates, tensors);
    modelSelections.push({ groupIndex, scores: scored.scores, candidateRef: scored.selected?.candidateRef ?? null,
      selected: scored.selected?.action ?? null });
    if (scored.reason !== null) reason = scored.reason;
    return scored.selected?.action;
  }
  async function read(file: string, origin: "model" | "bound_anchor") {
    const previous = options?.deferFreshness ? receipts.find(receipt => receipt.file === file && receipt.status === "observed") : undefined;
    if (previous) {
      reads.push({ file, origin: "retained_anchor" });
      return previous;
    }
    reads.push({ file, origin });
    const receipt = await session!.read(file);
    if (receipt.status !== "observed") gaps.add(`source_observation_failed:${file}`);
    return receipt;
  }
  async function verify(receipt: ObservedPythonSource, claims: readonly PythonOccurrenceRef[], name: string, point?: PythonOccurrenceRef) {
    checked.add(receipt.ref);
    let result;
    try {
      result = await verifyPythonSymbols(receipt, retained.get(receipt.ref)!, name,
        claims.map(claim => claim.occurrence),
        point && { span: point.occurrence.span, spelling: point.occurrence.spelling });
    } catch (error) {
      result = { accepted: claims.map(() => false), complete: false,
        reason: error instanceof Error ? error.message : "python_verifier_failed" };
    }
    verifications.push({ file: receipt.file, receiptRef: receipt.ref, claims, ...result });
    for (const [index, claim] of claims.entries()) {
      if (result.accepted[index]) verified.push(claim);
    }
    if (result.complete) closed.add(receipt.ref);
    else gaps.add(`verification_incomplete:${receipt.file}`);
    return result;
  }
  const report = (status: "achieved" | "incomplete" | "rejected") => ({
    schema, status, reasonCode: reason, query, mode, model, outcome, anchor, groups, modelSelections, declarations: verified,
    coverage: { complete: query.kind === "name" && closed.size === receipts.length
        && freshness.length === receipts.length && freshness.every(row => row.status === "current"),
      unread: receipts.filter(row => row.status === "unread").map(row => row.file), gaps: [...gaps] },
    trace: { ...traceBase, requestRef, reads: reads.map(row => ({ ...receipts.find(receipt => receipt.file === row.file), origin: row.origin })),
      verifications, freshness, stoppedAt: reason ?? outcome },
  });

  if (query.kind === "name") {
    const name = await normalizePythonQueryName(query.name);
    if (name === null) {
      reason = "PYTHON_SYMBOL_REQUEST_INVALID";
      return report("rejected");
    }
    for (let step = 0; step < 2 * receipts.length + 1; step += 1) {
      const unread = receipts.find(receipt => receipt.status === "unread");
      const pending = receipts.find((receipt): receipt is ObservedPythonSource =>
        receipt.status === "observed" && !checked.has(receipt.ref));
      const witnessed = verified.length > 0;
      const actions: (Action & { kind: NamedDeclarationActionKind })[] = [];
      if (unread) actions.push({ kind: "read_next_page", file: unread.file });
      if (pending) {
        const proposals = projectPythonSymbols(query, [pending], name).localCandidates.map(row => row.declaration);
        actions.push({ kind: "verify_declarations", receiptRef: pending.ref, proposals });
      }
      if ((mode === "one" && witnessed) || closed.size === receipts.length) {
        actions.push({ kind: "finish", outcome: witnessed ? "witnessed_match" : "scope_exhausted_no_match" });
      }
      if (!actions.length) actions.push({ kind: "insufficient_evidence" });
      const action = select(actions.map(action => candidate(action, encodeNamedDeclarationAction(action.kind, {
        remaining: unread !== undefined, incomplete: gaps.size > 0, pending: pending !== undefined, witnessed,
        one: mode === "one",
      }))));
      if (!action) break;
      if (action.kind === "read_next_page") {
        const source = await read(action.file, "model");
        if (source.status === "observed" && observedCensusGap(source, name)) gaps.add(`source_census_gap:${source.file}`);
      } else if (action.kind === "verify_declarations" && pending) {
        await verify(pending, action.proposals, name);
      } else {
        if (action.kind === "finish") outcome = action.outcome;
        else reason = "INSUFFICIENT_EVIDENCE";
        break;
      }
    }
  } else {
    const receipt = await read(query.file, "bound_anchor");
    const projected = projectPythonSymbols(query, receipts);
    anchor = projected.anchor;
    if (receipt.status !== "observed" || !anchor) {
      reason = receipt.status === "observed" ? "REFERENCE_AT_POSITION_UNOBSERVED" : "ANCHOR_OBSERVATION_FAILED";
      return report("incomplete");
    }
    const { facts } = receipt;
    const name = anchor.occurrence.name;
    const scope = anchor.occurrence.scope;
    const common = new Array<number>(64).fill(0);
    common[48] = Number(facts.scopes[scope]?.kind === "function");
    const binders = facts.occurrences.filter(row => row.name === name && row.kind !== "read" && row.kind !== "delete");
    const ownCount = binders.filter(row => row.scope === scope).length;
    common[49] = Number(ownCount > 0);
    common[50] = 1;
    common[51] = Number(projected.lexicalGaps.length > 0);
    if (model.encoderVersion === PYTHON_SYMBOL_CONTEXT_ENCODER_VERSION) {
      const binderScopes = new Set(binders.map(row => row.scope));
      common[54] = Number(ownCount > 1);
      for (let parent = facts.scopes[scope]?.parent; parent !== null && parent !== undefined; parent = facts.scopes[parent]?.parent) {
        if (facts.scopes[parent]?.kind === "function" && binderScopes.has(parent)) {
          common[55] = 1;
          break;
        }
      }
    }
    const candidates = projected.localCandidates.map(({ declaration }) => {
      const { occurrence } = declaration;
      const vector = common.slice();
      vector[1] = 1;
      vector[40] = Number(occurrence.scope === scope);
      vector[41] = Number(occurrence.scope !== scope);
      vector[42] = Number(facts.scopes[occurrence.scope]?.kind === "module");
      vector[43] = Number(occurrence.kind === "import");
      vector[44] = Number(occurrence.kind === "parameter");
      vector[45] = Number(occurrence.kind === "assignment");
      vector[46] = Number(occurrence.kind === "function");
      const start = occurrence.span.start;
      const at = anchor!.occurrence.span.start;
      vector[47] = Number(start.line < at.line || (start.line === at.line && start.codePointColumn < at.codePointColumn));
      const imp = projected.imports.find(row => row.receiptRef === receipt.ref && row.occurrence === occurrence.id);
      const missingMode: Candidate["missingMode"] = occurrence.kind === "import" && imp?.sourceHint.state !== "observed_source"
        ? [{ slot: 52, field: "importSource", reason: imp?.sourceHint.state ?? "source_unresolved" }] : [];
      vector[52] = missingMode.length ? -1 : Number(imp?.sourceHint.state === "observed_source");
      vector[53] = Number(imp?.alias != null);
      return candidate({ kind: "verify_binding", proposal: declaration }, vector, missingMode);
    });
    common[2] = 1;
    const action = select([...candidates, candidate({ kind: "insufficient_evidence" }, common)]);
    if (action?.kind === "verify_binding") {
      const result = await verify(receipt, [action.proposal], name, anchor);
      if (result.complete) outcome = "binding_verified";
      else reason = result.reason;
    } else if (action?.kind === "insufficient_evidence") {
      reason = projected.reasons.find(item => item !== "source_unread") ?? "INSUFFICIENT_EVIDENCE";
    }
  }

  const contributors = new Set(verified.map(claim => claim.receiptRef));
  const needsCompleteScope = query.kind === "name" && (mode === "all" || outcome === "scope_exhausted_no_match")
    && outcome !== null;
  for (const receipt of receipts) {
    if (options?.deferFreshness) break;
    if (receipt.status !== "observed" || (!needsCompleteScope && !contributors.has(receipt.ref))) continue;
    const check = await session.freshness(receipt);
    freshness.push(check);
    if (check.status !== "current") {
      contributors.delete(receipt.ref);
      closed.delete(receipt.ref);
      gaps.add(`freshness_${check.status}:${receipt.file}`);
      if (needsCompleteScope) outcome = null;
    }
  }
  for (let index = verified.length - 1; index >= 0; index -= 1) {
    if (!contributors.has(verified[index]!.receiptRef)) verified.splice(index, 1);
  }
  if (outcome !== "scope_exhausted_no_match" && !verified.length) outcome = null;
  if (!outcome && reason === null) reason = freshness.some(row => row.status !== "current") ? "SOURCE_NOT_CURRENT" : "INSUFFICIENT_EVIDENCE";
  return report(outcome ? "achieved" : "incomplete");
}
