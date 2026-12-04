import { randomUUID } from "node:crypto";
import type { EncoderMissingMode } from "../../training/unified-encoder.js";
import {
  loadUnifiedModelPackageFromFile, MODEL_INCOMPATIBLE, RUST_VALUE_SCOPE_ENCODER_VERSION, RUST_VALUE_SCOPE_TRAINED_VERSION,
  RUST_VALUE_SINK_DIAGNOSTIC_VERSION, RUST_VALUE_SINK_ENCODER_VERSION, RUST_VALUE_SINK_FROZEN_VERSION, RUST_VALUE_SINK_MODEL_ID,
  RUST_VALUE_SINK_ORDINAL_VERSION, RUST_VALUE_SINK_SCOPE_DIAGNOSTIC_VERSION, RUST_VALUE_SINK_SCOPE_ENCODER_VERSION,
  RUST_VALUE_SINK_SCOPE_FROZEN_VERSION, RUST_VALUE_SINK_SCOPE_TRAINED_VERSION, RUST_VALUE_SINK_TRAINED_VERSION,
  UnifiedModelPackageError,
} from "../../training/unified-model-package.js";
import {
  loadFeatureThresholdsFromFile, loadMissingModeTableFromFile, RUST_QUERY_THRESHOLD_BUCKETS,
  UNIFIED_FEATURE_THRESHOLDS_SCHEMA, UNIFIED_MISSING_MODE_SCHEMA,
} from "../../training/unified-thresholds.js";
import { isDeepStrictEqual } from "node:util";
import { observeRustBodySyntax, type RustByteSpan } from "./rust-body-syntax.js";
import { rustIdentifierName } from "./rust-source-observation.js";
import { projectValues, type PathEvent, type ValueRequest } from "./rust-value-observation.js";
import { createRustValueStepScorer, loadRustValueRelationModel } from "./rust-value-relation.js";
import {
  canCheckRustValueCrate, checkRustRetainedWriteLegality, rustValueWriteFacts, verifyRustSelectedWrite, type ValueWrite,
} from "./rust-value-write-proof.js";
import { scoreTsJsSymbolGroup } from "./tsjs-symbol-candidate-evidence.js";

type SinkRequest = Omit<ValueRequest, "direction"> & { direction: "sink"; resultMode: "one" | "all" };
type Stage = "root" | "choose_read" | "terminal";
type Action = { name: "observe" | "RETURN" | "DEFER" } | { name: "inspect_read"; read: ReadOccurrence };
type Coverage = "unassessed" | "observed_prefix" | "complete";
type Disposition = "pending" | "verified_from_root" | "excluded_other_verified_write" | "unresolved";
type ReadOccurrence = {
  token: PathEvent;
  ordinal: number;
  disposition: Disposition;
  reasonCode: string | null;
  decisionRef: string | null;
  originDecisionRef: string | null;
  write: ValueWrite | null;
};
type ReadDisposition = ReadOccurrence | (Omit<ReadOccurrence, "ordinal" | "disposition"> & { disposition: "excluded_before_effect" })
  | Pick<ReadOccurrence, "decisionRef" | "originDecisionRef">;
type Root = { token: RustByteSpan; write: ValueWrite; effectEnd: number; sourceReceipt: string };

const schema = "nnanything.nn-code.rust-value-sink.v1";
const readLimit = 16;
const writeLimit = 16;
const groupLimit = 34;
const route = { domain: "rust", decisionKind: "R" } as const;
const control = { observe: 0, inspect_read: 1, RETURN: 2, DEFER: 3 };
const stages = { root: 4, choose_read: 5, terminal: 6 };

function sameSpan(left: RustByteSpan, right: RustByteSpan) {
  return left.startByte === right.startByte && left.endByte === right.endByte;
}

function contains(container: RustByteSpan, token: RustByteSpan) {
  return container.startByte <= token.startByte && token.endByte <= container.endByte;
}

function spanRef(span: RustByteSpan) {
  return JSON.stringify([span.startByte, span.endByte]);
}

async function loadSelector(path: string) {
  const loaded = await loadUnifiedModelPackageFromFile(path);
  const { modelId, encoderVersion, version, resources, calibration, adoption } = loaded.package;
  const reduced = encoderVersion === RUST_VALUE_SINK_SCOPE_ENCODER_VERSION;
  const diagnostic = version === (reduced ? RUST_VALUE_SINK_SCOPE_DIAGNOSTIC_VERSION : RUST_VALUE_SINK_DIAGNOSTIC_VERSION);
  const allowed = reduced ? [RUST_VALUE_SINK_SCOPE_FROZEN_VERSION, RUST_VALUE_SINK_SCOPE_TRAINED_VERSION].includes(version)
    : encoderVersion === RUST_VALUE_SINK_ENCODER_VERSION
      && [RUST_VALUE_SINK_FROZEN_VERSION, RUST_VALUE_SINK_TRAINED_VERSION, RUST_VALUE_SINK_ORDINAL_VERSION].includes(version);
  if (modelId !== RUST_VALUE_SINK_MODEL_ID || !(diagnostic || allowed)
    || !(reduced || encoderVersion === RUST_VALUE_SINK_ENCODER_VERSION)
    || loaded.package.route.domain !== route.domain || loaded.package.route.decisionKind !== route.decisionKind
    || calibration !== "uncalibrated" || adoption !== "not_applied"
    || resources.thresholdsSchema !== UNIFIED_FEATURE_THRESHOLDS_SCHEMA || resources.missingModeSchema !== UNIFIED_MISSING_MODE_SCHEMA) {
    throw new UnifiedModelPackageError(MODEL_INCOMPATIBLE, "expected an isolated Rust sink selector package");
  }
  await requireRustSinkResources(loaded.resolvedResources.thresholdsPath, loaded.resolvedResources.missingModeTablePath, encoderVersion);
  return { model: { modelId, encoderVersion, version, route, packageRef: loaded.packagePath, diagnostic }, tensors: loaded.bind().tensors };
}

export async function requireRustSinkResources(thresholdsPath: string, missingPath: string, encoderVersion: string) {
  const [thresholds, missing] = await Promise.all([
    loadFeatureThresholdsFromFile(thresholdsPath, encoderVersion),
    loadMissingModeTableFromFile(missingPath),
  ]).catch((error: unknown) => {
    throw new UnifiedModelPackageError(MODEL_INCOMPATIBLE, error instanceof Error ? error.message : "invalid sink resources");
  });
  if (thresholds.route !== "rust/R") throw new UnifiedModelPackageError(MODEL_INCOMPATIBLE, "invalid Rust sink thresholds route");
  if (encoderVersion === RUST_VALUE_SINK_SCOPE_ENCODER_VERSION
    && (!isDeepStrictEqual(thresholds.buckets, RUST_QUERY_THRESHOLD_BUCKETS) || missing.entries.length !== 0)) {
    throw new UnifiedModelPackageError(MODEL_INCOMPATIBLE, "invalid Rust sink v2 encoding resources");
  }
}

export function rejectRustValueSink(request: unknown, reasonCode: string, stoppedAt: "request" | "model_load") {
  return { schema, request, model: null, status: "rejected", outcome: null, reasonCode, root: null, relations: [],
    modelSelections: [], originSelections: [], trace: { stoppedAt, reads: [], validSource: false } };
}

export async function runRustValueSink(repo: string, request: SinkRequest, selectorPath: string | null, originPath: string | null,
  includeSource = false) {
  if (!selectorPath || !originPath) return rejectRustValueSink(request, "MODEL_PACKAGE_REQUIRED", "model_load");
  const packages = await Promise.all([loadSelector(selectorPath), loadRustValueRelationModel(originPath)]).catch((error: unknown) => {
    if (error instanceof UnifiedModelPackageError) return error;
    throw error;
  });
  if (packages instanceof UnifiedModelPackageError) {
    return rejectRustValueSink(request, typeof packages.detail.resource === "string" ? MODEL_INCOMPATIBLE : packages.code, "model_load");
  }
  const [selector, origin] = packages;
  const reduced = selector.model.encoderVersion === RUST_VALUE_SINK_SCOPE_ENCODER_VERSION;
  const qualifiedOrigin = origin.model.encoderVersion === RUST_VALUE_SCOPE_ENCODER_VERSION && origin.model.version === RUST_VALUE_SCOPE_TRAINED_VERSION;
  if (reduced ? !qualifiedOrigin || !isDeepStrictEqual(origin.thresholds.buckets, RUST_QUERY_THRESHOLD_BUCKETS)
    : !qualifiedOrigin && !(selector.model.diagnostic && origin.model.diagnostic)) {
    return rejectRustValueSink(request, MODEL_INCOMPATIBLE, "model_load");
  }

  const requestRef = randomUUID();
  const modelSelections: { stepRef: string; stage: Stage; vectors: { candidateRef: string; vector: number[]; missingMode: readonly EncoderMissingMode[] }[];
    rawScores: { candidateRef: string; score: number }[]; selected: string | null; reason: string | null }[] = [];
  const originSelections: ReturnType<typeof createRustValueStepScorer>["modelSelections"] = [];
  const inventory: ReadOccurrence[] = [];
  const beforeEffect: PathEvent[] = [];
  const state: { root: Root | null; coverage: Coverage; enumerated: number; omitted: number; bytes: number;
    gap: string | null; legality: Awaited<ReturnType<typeof checkRustRetainedWriteLegality>> | null; retainedText: string | null } = {
    root: null, coverage: "unassessed", enumerated: 0, omitted: 0, bytes: 0, gap: null, legality: null, retainedText: null,
  };

  const inspectedGroups = () => modelSelections.length + originSelections.length;
  const terminal = { name: "RETURN" } as const;
  const defer = { name: "DEFER" } as const;
  const optionRef = (action: Action) => action.name === "inspect_read" ? "inspect_read@" + spanRef(action.read.token.span) : action.name;

  function choose(stage: Stage, actions: readonly Action[]) {
    const remaining = groupLimit - inspectedGroups();
    const counts = inventory.reduce((tally, occurrence) => {
      tally[occurrence.disposition]++;
      return tally;
    }, { pending: 0, verified_from_root: 0, excluded_other_verified_write: 0, unresolved: 0 });
    const vectors = actions.map(action => {
      const vector = new Array<number>(64).fill(0);
      vector[control[action.name]] = 1;
      vector[stages[stage]] = 1;
      if (action.name === "inspect_read" && state.root) {
        const read = action.read;
        const write = state.root.write;
        vector[16] = (read.token.span.startByte - state.root.effectEnd) / state.bytes;
        vector[17] = read.ordinal / readLimit;
        if (!reduced) {
          vector[18] = Number(contains(read.token.blockSpan, write.span));
          vector[19] = Number(contains(write.blockSpan, read.token.span));
        }
      }
      vector[20] = counts.pending / readLimit;
      vector[21] = counts.verified_from_root / readLimit;
      vector[22] = Math.min(readLimit, beforeEffect.length + counts.excluded_other_verified_write) / readLimit;
      vector[23] = counts.unresolved / readLimit;
      vector[24] = Number(state.coverage === "complete");
      vector[25] = remaining / groupLimit;
      vector[26] = Number(request.resultMode === "one");
      return { candidateRef: optionRef(action), vector, missingMode: [] };
    });
    const result = scoreTsJsSymbolGroup(vectors, selector.tensors);
    const stepRef = requestRef + ":sink:" + modelSelections.length;
    const selected = actions.find(action => optionRef(action) === result.selected?.candidateRef);
    modelSelections.push({ stepRef, stage, vectors, rawScores: result.scores, selected: selected ? optionRef(selected) : null, reason: result.reason });
    return { stepRef, selected, reason: result.reason };
  }

  let stop: string | null = null;
  let published = false;
  const first = choose("root", [{ name: "observe" }, defer]);
  const source = first.selected?.name === "observe"
    ? await observeRustBodySyntax(repo, request.file, async (syntax, receipt, bytes, lines, rustc) => {
      const projection = projectValues(syntax, bytes, lines, { ...request, direction: "origin" }, receipt, true);
      const token = projection.anchor;
      state.bytes = bytes.length;
      if (includeSource) state.retainedText = bytes.toString("utf8");
      const matches = token && rustIdentifierName(token.spelling) === rustIdentifierName(request.name);
      const validAnchor = matches && token && (token.kind === "local_pattern" || token.kind === "bare_path" && token.role === "assignee_syntax");
      const facts = rustValueWriteFacts(projection.events, { spelling: request.name });
      const write = validAnchor
        ? facts.writes.find(item => sameSpan(item.kind === "initializer" ? item.patternSpan : item.assigneeSpan,
          token.kind === "local_pattern" ? token.patternSpan : token.span))
        : undefined;
      const rhs = write?.rhsSpan;
      if (!write || !rhs) {
        const noInitializer = validAnchor && token.kind === "local_pattern"
          && facts.declarations.some(item => sameSpan(item.patternSpan, token.patternSpan) && item.rhsSpan === null);
        const unassessedRoot = validAnchor && projection.boundary !== null || !token && projection.bodyCoverage !== "complete";
        state.gap = noInitializer ? "RUST_SINK_NO_INITIALIZER" : unassessedRoot ? "RUST_SINK_ROOT_UNASSESSED" : "RUST_SINK_ANCHOR_INVALID";
      } else {
        state.root = { token: token!.span, write, effectEnd: rhs.endByte, sourceReceipt: receipt };
        if (!canCheckRustValueCrate(lines)) state.gap = "RUST_VALUE_CRATE_SCOPE_UNASSESSED";
        else {
          state.legality = await checkRustRetainedWriteLegality(rustc, bytes);
          if (!state.legality.legal) state.gap = "RUST_VALUE_WRITE_ILLEGAL";
        }
      }

      if (state.root && state.legality?.legal) {
        const reads = projection.events.filter((event): event is PathEvent => event.kind === "bare_path"
          && event.role === "rvalue" && rustIdentifierName(event.spelling) === rustIdentifierName(request.name));
        state.enumerated = reads.length;
        const effectEnd = state.root.effectEnd;
        for (const token of reads) {
          if (token.span.endByte <= effectEnd) {
            beforeEffect.push(token);
          } else if (inventory.length < readLimit) {
            inventory.push({ token, ordinal: inventory.length, disposition: "pending",
              reasonCode: null, decisionRef: null, originDecisionRef: null, write: null });
          } else {
            state.omitted++;
          }
        }
        state.coverage = projection.bodyCoverage === "complete" && state.omitted === 0 ? "complete" : "observed_prefix";
        state.gap = projection.boundary?.reasonCode ?? (state.omitted ? "RUST_SINK_READ_LIMIT" : null);
      }

      for (;;) {
        const pending = inventory.filter(read => read.disposition === "pending");
        const witness = inventory.some(read => read.disposition === "verified_from_root");
        const complete = state.coverage === "complete" && inventory.every(read => read.disposition !== "pending" && read.disposition !== "unresolved");
        const mayReturn = complete || request.resultMode === "one" && witness;
        const mayInspect = pending.length > 0 && groupLimit - inspectedGroups() >= 3;
        const options: Action[] = mayInspect ? pending.map(read => ({ name: "inspect_read", read })) : [];
        if (mayReturn) options.push(terminal);
        options.push(defer);
        const decision = choose(mayInspect ? "choose_read" : "terminal", options);
        if (decision.selected?.name !== "inspect_read") {
          published = decision.selected?.name === "RETURN";
          stop = decision.reason ?? state.gap ?? inventory.find(read => read.reasonCode !== null)?.reasonCode
            ?? (pending.length && !mayInspect ? "RUST_SINK_BUDGET_EXHAUSTED" : null);
          if (!published) stop ??= "RUST_SINK_MODEL_DEFERRED";
          return;
        }
        const read = decision.selected.read;
        read.decisionRef = decision.stepRef;
        if (facts.writes.length > writeLimit) {
          read.disposition = "unresolved";
          read.reasonCode = "RUST_SINK_WRITE_LIMIT";
          continue;
        }
        const anchor = read.token;
        const scorer = createRustValueStepScorer({ ...request, direction: "origin", name: anchor.spelling,
          line: anchor.span.startLine, column: anchor.span.startCol }, requestRef + ":read:" + anchor.span.startByte, origin);
        const judgment = scorer.choose([...facts.writes.map(item => spanRef(item.span)), "unknown"],
          { receipt, outcome: "success", gap: null }, { anchor, ...facts });
        originSelections.push(...scorer.modelSelections);
        read.originDecisionRef = judgment.stepId;
        const selected = facts.writes.find(item => spanRef(item.span) === judgment.selected?.targetRef);
        if (selected && verifyRustSelectedWrite(selected, facts.writes, facts.declarations, anchor)) {
          read.write = selected;
          read.disposition = selected === state.root?.write ? "verified_from_root" : "excluded_other_verified_write";
        } else {
          read.disposition = "unresolved";
          read.reasonCode = judgment.reason ?? (selected ? "RUST_SINK_WRITE_REJECTED" : "RUST_SINK_ORIGIN_UNKNOWN");
        }
      }
    }) : null;

  const fresh = source?.status === "observed";
  const sourceTrace = source?.trace;
  const sourceReceipt = sourceTrace && "sourceReceipt" in sourceTrace ? sourceTrace.sourceReceipt : null;
  const freshnessReceipt = sourceTrace && "freshnessReceipt" in sourceTrace ? sourceTrace.freshnessReceipt : null;
  if (!fresh) stop = source?.reasonCode ?? first.reason ?? "RUST_SINK_MODEL_DEFERRED";
  const relations = fresh ? inventory.filter(read => read.disposition === "verified_from_root")
    .map(read => ({ read: read.token, originDecisionRef: read.originDecisionRef, decisionRef: read.decisionRef, sourceReceipt: read.token.sourceReceipt })) : [];
  const achieved = fresh && published;
  const outcome = achieved ? relations.length ? "witnessed_match" : "scope_exhausted_no_match" : null;
  const dispositions: ReadDisposition[] = fresh ? [
    ...beforeEffect.map(token => ({ token, disposition: "excluded_before_effect" as const,
      reasonCode: null, decisionRef: null, originDecisionRef: null, write: null })),
    ...inventory,
  ] : inventory.map(read => ({ decisionRef: read.decisionRef, originDecisionRef: read.originDecisionRef }));
  return { schema, request, model: selector.model, originModel: origin.model, status: achieved ? "achieved" : "incomplete", outcome,
    reasonCode: achieved ? null : stop, root: fresh ? state.root : null, relations, modelSelections,
    originSelections: fresh ? originSelections : originSelections.map(selection => ({ ...selection, relationEvidence: null })),
    trace: { ...sourceTrace, sourceReceipt, freshnessReceipt,
      reads: source?.trace.reads ?? [], validSource: fresh,
      coverage: fresh ? state.coverage : "unassessed", enumeratedReads: state.enumerated, admittedReads: inventory.length,
      omittedReads: state.omitted, unknownTail: !fresh || state.coverage === "unassessed"
        || state.coverage === "observed_prefix" && state.gap !== "RUST_SINK_READ_LIMIT",
      firstGap: state.gap, legality: state.legality, scoredGroups: inspectedGroups(),
      terminal: modelSelections.at(-1)?.selected ?? null,
      ...(fresh && state.retainedText !== null ? { retainedSource: { receipt: source.trace.sourceReceipt,
        repo, file: request.file, text: state.retainedText } } : {}),
      dispositions } };
}
