import { readFile } from "node:fs/promises";
import { basename, isAbsolute, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { encodeRustCallRelationStep } from "../adapters/cli/rust-call-relation.js";
import { rustIdentifierName } from "../adapters/cli/rust-source-observation.js";
import { scoreTsJsSymbolGroup } from "../adapters/cli/tsjs-symbol-candidate-evidence.js";
import type { EncoderResult, FeatureThresholds } from "./unified-encoder.js";
import type { UnifiedTensors } from "./unified-forward.js";
import { RUST_CALL_RELATION_ENCODER_VERSION, RUST_CALL_RELATION_FROZEN_VERSION, RUST_CALL_RELATION_MODEL_ID } from "./unified-model-package.js";
import type { StudentGroup } from "./unified-student-converter.js";
import type { SupervisionRow } from "./unified-supervision-converter.js";
import { UnifiedTrainDataError } from "./unified-train-config.js";

type StepContext = Parameters<typeof encodeRustCallRelationStep>[0];
type Relation = NonNullable<Parameters<typeof encodeRustCallRelationStep>[2]>;
type RecordedStep = { context: StepContext; relation: Relation | null; vectors: readonly EncoderResult[];
  rawScores: readonly { candidateRef: string; score: number }[]; selected: string | null; reason: string | null };
type Observation = { observationRef: string; selectedBy: string; target: Relation["target"];
  body: { bodyCoverage: string; candidates: readonly Relation["call"][];
  caller: { sourceReceipt: string } | null } };
type ReadReceipt = { runId: string; file: string; bytesRead: number; complete: boolean; identity: unknown };
type Capture = {
  partition: string;
  sourceGroup: string;
  requestRef: string;
  source: string;
  nnCode: {
    argv: readonly string[];
    exit: number;
    stdout: {
      schema: string;
      status: string;
      request: { kind: string; file: string; entry: { name: string } };
      model: { modelId: string; encoderVersion: string; version: string; packageRef: string; diagnostic: boolean };
      trace: { validSource: boolean; sourceReceipt: string; freshnessReceipt: string; reads: readonly ReadReceipt[];
        observations: readonly Observation[]; terminal: string | null;
        retainedSource?: { receipt: string; repo: string; file: string; text: string } };
      modelSelections: readonly RecordedStep[];
    };
  };
};

function assertReceipt(test: unknown, message: string): asserts test {
  if (!test) throw new UnifiedTrainDataError(message);
}

function verifyCapturedCommand(argv: readonly string[], request: Capture["nnCode"]["stdout"]["request"],
  snapshot: NonNullable<Capture["nnCode"]["stdout"]["trace"]["retainedSource"]>, frozenPath: string) {
  const [bin, command, ...options] = argv;
  if (!bin || !isAbsolute(bin) || basename(bin) !== "nn-code" || command !== "calls") return false;
  const expected = new Map([
    ["--language", "rust"], ["--repo", snapshot.repo], ["--scope", request.file], ["--entry-file", request.file],
    ["--entry-symbol", request.entry.name], ["--model-package", resolve(frozenPath)],
    ["--compact", null], ["--capture-source", null], ["--no-log", null],
  ]);
  for (let index = 0; index < options.length; index++) {
    const flag = options[index]!;
    if (!expected.has(flag)) return false;
    const operand = expected.get(flag);
    if (operand !== null && options[++index] !== operand) return false;
    expected.delete(flag);
  }
  return expected.size === 0 && isAbsolute(snapshot.repo);
}

export async function requireRustCallFitReceipts(
  observationPath: string | undefined,
  student: readonly StudentGroup[],
  labels: ReadonlyMap<string, SupervisionRow>,
  thresholds: FeatureThresholds,
  frozenPath: string,
  tensors: UnifiedTensors,
) {
  try {
    assertReceipt(observationPath, "Rust call training requires captured observations");
    const raw = await readFile(resolve(observationPath), "utf8");
    const captures = raw.split(/\r?\n/u).filter(line => line.trim()).map(line => JSON.parse(line) as Capture);
    const pendingRequests = new Map<string, StudentGroup[]>();
    for (const group of student) {
      const request = pendingRequests.get(group.requestRef) ?? [];
      request.push(group);
      pendingRequests.set(group.requestRef, request);
    }
    assertReceipt(captures.length > 0 && captures.length === pendingRequests.size,
      "Rust call training request count differs from the frozen captures");
    for (const capture of captures) {
      const { partition, sourceGroup, requestRef, nnCode } = capture;
      const { model, trace, request, modelSelections } = nnCode.stdout;
      const groups = pendingRequests.get(requestRef);
      const [read, freshness] = trace.reads;
      const snapshot = trace.retainedSource;
      const size = Buffer.byteLength(capture.source, "utf8");
      assertReceipt(partition === "TRAIN" && groups && groups.length >= 2 && modelSelections.length === groups.length
        && nnCode.stdout.schema === "nnanything.nn-code.rust-call-relation.v1"
        && (nnCode.stdout.status === "achieved" && nnCode.exit === 0 || nnCode.stdout.status === "incomplete" && nnCode.exit === 2)
        && request.kind === "calls" && request.entry.name
        && model.modelId === RUST_CALL_RELATION_MODEL_ID && model.encoderVersion === RUST_CALL_RELATION_ENCODER_VERSION
        && model.version === RUST_CALL_RELATION_FROZEN_VERSION && model.diagnostic === false
        && model.packageRef === resolve(frozenPath)
        && trace.validSource === true && trace.reads.length === 2 && read && freshness
        && read.runId === trace.sourceReceipt && freshness.runId === trace.freshnessReceipt && read.runId !== freshness.runId
        && read.complete && freshness.complete && read.file === request.file && freshness.file === request.file
        && snapshot?.receipt === read.runId && snapshot.file === request.file && snapshot.text === capture.source
        && verifyCapturedCommand(nnCode.argv, request, snapshot, frozenPath)
        && read.bytesRead === size && freshness.bytesRead === size && isDeepStrictEqual(read.identity, freshness.identity),
      `Rust call frozen observation or partition does not match ${requestRef}`);
      const selections = new Map(modelSelections.map((step, index) => [step.context.stepId, { step, index }]));
      const observedBodies = new Map<string, { observation: Observation; after: number }>();
      for (const observed of trace.observations) {
        const selected = selections.get(observed.selectedBy);
        const action = selected?.step.context.candidateGroup.candidates.find(item => item.optionSemantics === "observe");
        const entryMatch = selected?.index === 0 && action?.targetRef === request.file
          && rustIdentifierName(observed.target.symbol.name) === rustIdentifierName(request.entry.name);
        assertReceipt(!observedBodies.has(observed.observationRef) && selected?.step.selected === "observe"
          && (entryMatch || action?.targetRef === observed.target.ref)
          && observed.target.sourceReceipt === read.runId && observed.body.caller?.sourceReceipt === read.runId,
        `Rust call body observation was not selected by its recorded model step: ${requestRef}`);
        observedBodies.set(observed.observationRef, { observation: observed, after: selected.index });
      }
      for (const [index, group] of groups.entries()) {
        const step = modelSelections[index]!;
        const { context, relation } = step;
        const label = labels.get(group.group_id);
        const available = context.candidateGroup.candidates;
        const choices = available.map(candidate => candidate.optionSemantics).sort().join("|");
        const options = choices === "DEFER|observe" || choices === "DEFER|RETURN" || choices === "DEFER"
          || choices === "judge=false|judge=true|judge=unknown";
        const receipt = index === 0 ? null : read.runId;
        assertReceipt(group.partition === "TRAIN" && group.language === "rust" && group.sourceGroup === sourceGroup
          && context.requestRef === requestRef && context.stepId === `${requestRef}:step:${index}`
          && group.stepId === context.stepId && group.stepContextRef === context.contextId
          && group.candidateGroupRef === context.candidateGroup.candidateGroupRef
          && context.candidateGroup.enumeration === "complete" && context.candidateGroup.count === available.length
          && context.action.receiptRef === receipt && isDeepStrictEqual(group.evidenceRefs, receipt ? [receipt] : [])
          && label && label.partition === "TRAIN" && !label.labelMissing && label.goldAllowedCandidateRefs.length === 1
          && "requestRef" in label && label.requestRef === requestRef && "stepId" in label && label.stepId === context.stepId
          && options && (index > 0 || choices === "DEFER|observe"),
        `Rust call step is not bound to its frozen source or supervision: ${group.group_id}`);
        const candidate = available.find(item => item.candidateRef === label.goldAllowedCandidateRefs[0]);
        assertReceipt(candidate, `Rust call supervision selects an absent option: ${group.group_id}`);
        if (choices.startsWith("judge=")) {
          const bodyRef = context.state.evidence[0]?.resultRef;
          const observed = bodyRef ? observedBodies.get(bodyRef) : undefined;
          const body = observed?.observation.body;
          assertReceipt(relation && observed && observed.after < index && body?.caller?.sourceReceipt === receipt
            && relation.call.sourceReceipt === receipt && relation.target.sourceReceipt === receipt
            && relation.target.symbol.file === request.file && relation.target.symbol.kind === "function"
            && isDeepStrictEqual(relation.target.symbol.lexicalScope, ["crate"])
            && relation.target.ref === JSON.stringify([request.file,relation.target.symbol.declSpan])
            && body.candidates.some(call => isDeepStrictEqual(call, relation.call))
            && relation.call.bindings.every(binding => binding.sourceReceipt === receipt)
            && available.every(item => item.candidateKind === "relation" && item.targetRef === relation.target.ref)
            && (body.bodyCoverage === "complete" ? candidate.optionSemantics !== "judge=unknown"
              : body.bodyCoverage === "partial" && candidate.optionSemantics === "judge=unknown"),
          `Rust call relation is not joined to its complete captured evidence: ${group.group_id}`);
        } else {
          const expected = choices === "DEFER|observe" ? "observe" : choices === "DEFER|RETURN" ? "RETURN" : "DEFER";
          assertReceipt(relation === null && candidate.optionSemantics === expected,
            `Rust call control group has invalid supervision: ${group.group_id}`);
        }
        const encodings = encodeRustCallRelationStep(context, thresholds, relation);
        const scored = scoreTsJsSymbolGroup(encodings, tensors);
        assertReceipt(isDeepStrictEqual(encodings, step.vectors) && isDeepStrictEqual(scored.scores, step.rawScores)
          && (available.find(item => item.candidateRef === scored.selected?.candidateRef)?.optionSemantics ?? null) === step.selected
          && scored.reason === step.reason
          && isDeepStrictEqual(group.candidates, available.map((item, candidateIndex) => {
            const encoding = encodings[candidateIndex]!;
            return { candidateRef: item.candidateRef, optionSemantics: item.optionSemantics,
              candidateKind: item.candidateKind, input: encoding.vector, missingMode: encoding.missingMode };
          })), `Rust call complete captured group differs from its standard encoding: ${group.group_id}`);
      }
      pendingRequests.delete(requestRef);
    }
  } catch (error) {
    if (error instanceof UnifiedTrainDataError) throw error;
    throw new UnifiedTrainDataError(`Rust call observation binding failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}
