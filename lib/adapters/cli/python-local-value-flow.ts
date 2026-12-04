import {
  loadUnifiedModelPackageFromFile, MODEL_INCOMPATIBLE, PYTHON_LOCAL_VALUE_ENCODER_VERSION,
  PYTHON_LOCAL_VALUE_FROZEN_VERSION, PYTHON_LOCAL_VALUE_MODEL_ID, PYTHON_LOCAL_VALUE_TRAINED_VERSION, UnifiedModelPackageError,
} from "../../training/unified-model-package.js";
import {
  loadFeatureThresholdsFromFile, loadMissingModeTableFromFile, UNIFIED_FEATURE_THRESHOLDS_SCHEMA, UNIFIED_MISSING_MODE_SCHEMA,
} from "../../training/unified-thresholds.js";
import { createPythonSourceSession, pythonCoordinates, type PythonSymbolRequest } from "./python-symbol-observation.js";
import type { PythonOccurrence, PythonSourceSpan } from "./python-source-facts.js";
import { normalizePythonQueryName } from "./python-symbol-verifier.js";
import { observePythonLocalEffects } from "./python-value-flow-observation.js";
import { scoreTsJsSymbolGroup } from "./tsjs-symbol-candidate-evidence.js";

type ValueRequest = {
  readonly repo: string;
  readonly file: string;
  readonly name: string;
  readonly line: number;
  readonly column: number;
  readonly direction: "origin" | "sink";
};
type Effect = {
  occurrence: PythonOccurrence;
  order: number;
  statement: number;
  kind: "read" | "constant_write" | "copy_write";
};
type Action =
  | { kind: "verify_write"; effect: Effect }
  | { kind: "verify_read"; effect: Effect }
  | { kind: "finish" }
  | { kind: "insufficient_evidence" };
type Candidate = { candidateRef: string; action: Action; vector: number[]; missingMode: [] };
type Proof = {
  writer: PythonOccurrence;
  reader: PythonOccurrence;
  status: "reaches" | "killed" | "unconfirmed";
  interveningWrite: PythonOccurrence | null;
};

async function loadPythonLocalValueModel(path: string) {
  const loaded = await loadUnifiedModelPackageFromFile(path);
  const { modelId, version, encoderVersion, route, calibration, adoption, resources } = loaded.package;
  if (modelId !== PYTHON_LOCAL_VALUE_MODEL_ID || (version !== PYTHON_LOCAL_VALUE_FROZEN_VERSION && version !== PYTHON_LOCAL_VALUE_TRAINED_VERSION)
    || encoderVersion !== PYTHON_LOCAL_VALUE_ENCODER_VERSION || route.domain !== "python" || route.decisionKind !== "R"
    || calibration !== "uncalibrated" || adoption !== "not_applied"
    || resources.thresholdsSchema !== UNIFIED_FEATURE_THRESHOLDS_SCHEMA || resources.missingModeSchema !== UNIFIED_MISSING_MODE_SCHEMA) {
    throw new UnifiedModelPackageError(MODEL_INCOMPATIBLE, "expected the dedicated Python local value-flow candidate");
  }
  const [thresholds] = await Promise.all([
    loadFeatureThresholdsFromFile(loaded.resolvedResources.thresholdsPath),
    loadMissingModeTableFromFile(loaded.resolvedResources.missingModeTablePath),
  ]).catch((error: unknown) => {
    throw new UnifiedModelPackageError(MODEL_INCOMPATIBLE, error instanceof Error ? error.message : "invalid value-flow resources");
  });
  if (thresholds.route !== "python/R") throw new UnifiedModelPackageError(MODEL_INCOMPATIBLE, "value-flow thresholds use another route");
  return { tensors: loaded.bind().tensors, model: { modelId, version, encoderVersion, route, packageRef: loaded.packagePath } };
}

function positionOf(span: PythonSourceSpan) {
  return [span.start.line, span.start.utf8ByteColumn, span.end.line, span.end.utf8ByteColumn].join(":");
}

const actionSlot = { verify_write: 16, verify_read: 17, finish: 18, insufficient_evidence: 19 } as const;

export async function runPythonLocalValueFlow(request: ValueRequest, packagePath: string) {
  const { repo, file, name, line, column, direction } = request;
  const sink = direction === "sink";
  const schema = "nnanything.nn-code.python-local-value-flow.v1";
  const traceBase = { backend: "python.local-value-flow.unified-64", coordinateSystem: pythonCoordinates };
  const query: PythonSymbolRequest["query"] = { kind: "reference", file, line, column };
  const session = await createPythonSourceSession({ repo, files: [file], mode: "all", query });
  const normalizedName = await normalizePythonQueryName(name);
  if (!session || normalizedName === null) {
    return { schema, status: "rejected", reasonCode: "PYTHON_VALUE_REQUEST_INVALID", modelSelections: [],
      trace: { ...traceBase, stoppedAt: "request", reads: [] } };
  }
  const { tensors, model } = await loadPythonLocalValueModel(packagePath);
  const { requestRef, receipts, retained } = session;
  const groups: Candidate[][] = [];
  const modelSelections: {
    groupIndex: number; scores: { candidateRef: string; score: number }[]; candidateRef: string | null; selected: Action | null;
  }[] = [];
  const verifications: Proof[] = [];
  const edges: { file: string; from: PythonOccurrence; to: PythonOccurrence; evidenceRefs: string[] }[] = [];
  let reasonCode: string | null = null;
  let effectGap: { reason: string; position: readonly number[] | null } | null = null;
  let freshness: Awaited<ReturnType<typeof session.freshness>> | null = null;
  let anchor: PythonOccurrence | null = null;
  let pending: Effect[] = [];
  let provenComplete = false;

  const report = () => ({ schema, model, direction, anchor, status: provenComplete ? "achieved" : "incomplete",
    reasonCode, edges, modelSelections, groups,
    coverage: { complete: provenComplete, pending: pending.map(effect => effect.occurrence), gap: effectGap },
    trace: { ...traceBase, requestRef, reads: receipts, verifications, freshness, stoppedAt: reasonCode ?? "finished" } });

  function select(actions: Action[], gap = false, root?: Effect, writes: Effect[] = []) {
    const groupIndex = groups.length;
    const pendingEffects = actions.some(action => "effect" in action);
    const candidates = actions.map((action): Candidate => {
      const vector = new Array<number>(64).fill(0);
      vector[actionSlot[action.kind]] = 1;
      vector[20] = Number(pendingEffects);
      vector[21] = Number(gap);
      vector[22] = 1;
      vector[23] = Number(edges.length !== 0);
      vector[24] = Number(sink);
      if (root && "effect" in action) {
        const writer = action.kind === "verify_write" ? action.effect : root;
        const reader = action.kind === "verify_read" ? action.effect : root;
        vector[40] = Number(writer.occurrence.scope === reader.occurrence.scope);
        vector[41] = 1;
        vector[42] = Number(writer.kind === "constant_write");
        vector[43] = Number(writer.kind === "copy_write");
        vector[44] = Number(writes.some(write => writer.order < write.order && write.order < reader.order));
        vector[45] = Number(writer.order < reader.order);
      }
      const candidateRef = JSON.stringify([requestRef, groupIndex, action.kind, "effect" in action ? action.effect.occurrence.id : null]);
      return { candidateRef, action, vector, missingMode: [] };
    });
    groups.push(candidates);
    const scored = scoreTsJsSymbolGroup(candidates, tensors);
    const selected = scored.selected?.action ?? null;
    modelSelections.push({ groupIndex, selected, scores: scored.scores, candidateRef: scored.selected?.candidateRef ?? null });
    if (!reasonCode) reasonCode = scored.reason ?? (selected?.kind === "insufficient_evidence" ? "VALUE_INSUFFICIENT_EVIDENCE" : null);
    return selected;
  }

  const receipt = await session.read(file);
  if (receipt.status !== "observed") {
    reasonCode = "VALUE_SOURCE_OBSERVATION_FAILED";
    return report();
  }
  const source = receipt;
  const matching = source.facts.occurrences.filter(item => item.name === normalizedName
    && (item.kind === "read" || item.kind === "assignment")
    && item.span.start.line === line && item.span.start.codePointColumn === column);
  const bound = matching.length === 1 ? matching[0] : undefined;
  if (!bound) {
    reasonCode = "VALUE_ANCHOR_UNOBSERVED";
    return report();
  }
  anchor = bound;
  let observed;
  try {
    observed = await observePythonLocalEffects(source, retained.get(source.ref)!, bound.scope);
  } catch (error) {
    observed = { reason: error instanceof Error ? error.message : "value_effect_observation_failed", position: null };
  }
  if ("reason" in observed) {
    effectGap = observed;
    reasonCode = "VALUE_REGION_UNADMITTED";
    select([{ kind: "insufficient_evidence" }], true);
    return report();
  }

  const symbols = new Map(source.facts.occurrences.filter(item => item.name === normalizedName && item.scope === bound.scope)
    .map(item => [positionOf(item.span), item] as const));
  const effects = observed.events.flatMap((event, order): Effect[] => {
    if (event.name !== normalizedName) return [];
    const occurrence = symbols.get(event.position.join(":"));
    if (!occurrence || occurrence.kind !== (event.kind === "read" ? "read" : "assignment")) return [];
    return [{ occurrence, order, statement: event.statement, kind: event.kind }];
  });
  const root = effects.find(effect => effect.occurrence.id === bound.id);
  if (!root || sink === (root.kind === "read")
    || effects.length !== observed.events.filter(event => event.name === normalizedName).length) {
    reasonCode = "VALUE_EFFECT_CENSUS_UNCONFIRMED";
    select([{ kind: "insufficient_evidence" }], true);
    return report();
  }

  const writes = effects.filter(effect => effect.kind !== "read");
  const latestFirst = writes.slice().reverse();
  const abstain: Action = { kind: "insufficient_evidence" };
  function verify(writer: Effect, reader: Effect) {
    // Check the selected claim against the CPython effects in the retained region.
    // A failed origin claim never selects the intervening write as a replacement.
    const intervening = latestFirst.find(write => writer.order < write.order && write.order < reader.order);
    const status = writer.kind === "read" || reader.kind !== "read" || writer.order >= reader.order ? "unconfirmed"
      : intervening ? "killed" : "reaches";
    verifications.push({ writer: writer.occurrence, reader: reader.occurrence, status,
      interveningWrite: intervening?.occurrence ?? null });
    if (status === "reaches") edges.push({ file, from: writer.occurrence, to: reader.occurrence, evidenceRefs: [source.ref] });
    return status;
  }

  if (sink) {
    pending = effects.filter(effect => effect.kind === "read" && effect.order > root.order);
    for (const reader of pending.slice()) {
      const selected = select([{ kind: "verify_read", effect: reader }, abstain], false, root, writes);
      if (selected?.kind !== "verify_read") return reportWithFreshness(false);
      if (verify(root, selected.effect) === "unconfirmed") {
        reasonCode = "VALUE_RELATION_UNCONFIRMED";
        return reportWithFreshness(false);
      }
      pending.shift();
    }
    return reportWithFreshness(select([{ kind: "finish" }])?.kind === "finish");
  }

  const candidates: Action[] = writes.filter(write => write.order < root.order).map(effect => ({ kind: "verify_write", effect }));
  const selected = select([...candidates, abstain], false, root, writes);
  if (selected?.kind !== "verify_write") return report();
  const proven = verify(selected.effect, root) === "reaches";
  if (!proven) reasonCode = "VALUE_RELATION_UNCONFIRMED";
  return reportWithFreshness(proven);

  async function reportWithFreshness(complete: boolean) {
    if (complete || edges.length !== 0) {
      freshness = await session!.freshness(source);
      if (freshness.status !== "current") {
        reasonCode ??= "SOURCE_NOT_CURRENT";
        edges.length = 0;
        complete = false;
      }
    }
    provenComplete = complete;
    return report();
  }
}
