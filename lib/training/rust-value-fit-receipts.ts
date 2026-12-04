import { readFile } from "node:fs/promises";
import { basename, isAbsolute, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { sourceRanges } from "../adapters/cli/rust-body-syntax.js";
import { rustIdentifierName } from "../adapters/cli/rust-source-observation.js";
import { encodeRustValueRelationStep, type runRustValueRelation } from "../adapters/cli/rust-value-relation.js";
import type { projectValues, ValueRequest } from "../adapters/cli/rust-value-observation.js";
import { rustValueWriteFacts } from "../adapters/cli/rust-value-write-proof.js";
import { scoreTsJsSymbolGroup } from "../adapters/cli/tsjs-symbol-candidate-evidence.js";
import type { FeatureThresholds } from "./unified-encoder.js";
import type { UnifiedTensors } from "./unified-forward.js";
import { RUST_VALUE_RELATION_MODEL_ID, rustValueRelationFrozenVersion } from "./unified-model-package.js";
import type { StudentGroup } from "./unified-student-converter.js";
import type { SupervisionRow } from "./unified-supervision-converter.js";
import { UnifiedTrainDataError } from "./unified-train-config.js";

type RuntimeResult = Awaited<ReturnType<typeof runRustValueRelation>>;
type RuntimeSelection = RuntimeResult["modelSelections"][number];
type RetainedTrace = { validSource: boolean; sourceReceipt: string; freshnessReceipt: string;
  retainedSource: { receipt: string; repo: string; file: string; text: string } | null;
  reads: readonly { runId: string; file: string; bytesRead: number; complete: boolean; identity: unknown }[];
  observation: ReturnType<typeof projectValues> | null };
type Capture = { partition: string; sourceGroup: string; requestRef: string; source: string;
  nnCode: { argv: readonly string[]; exit: number; stdout: {
    schema: string; status: string; request: ValueRequest; model: RuntimeResult["model"];
    modelSelections: readonly RuntimeSelection[]; trace: RetainedTrace } } };
type OracleExecution = { compiler: { exit: number }; execution: { exit: number; stdout: string }; readValue: number };
type Oracle = { partition: string; sourceGroup: string; requestRef: string; compiler: { exit: number; stdout: string };
  anchorHirId: string; baseline: OracleExecution; goldTargetRef: string; effects: readonly {
    targetRef: string; localHirId: string; replacementSource: string; counterfactual: OracleExecution; feedsRead: boolean }[] };

function assertReceipt(condition: unknown, message: string): asserts condition {
  if (!condition) throw new UnifiedTrainDataError(message);
}

function captureMatchesCommand(argv: readonly string[], request: ValueRequest, repo: string, frozenPath: string) {
  const [binary, command, ...args] = argv;
  if (!binary || !isAbsolute(binary) || basename(binary) !== "nn-code" || command !== "value-flow" || !isAbsolute(repo)) return false;
  const flags = new Map([
    ["--language", "rust"], ["--repo", repo], ["--scope", request.file], ["--anchor-file", request.file],
    ["--anchor-symbol", request.name], ["--anchor-line", String(request.line)], ["--anchor-column", String(request.column)],
    ["--direction", "origin"], ["--model-package", resolve(frozenPath)], ["--capture-source", null],
    ["--compact", null], ["--no-log", null],
  ]);
  for (let i = 0; i < args.length; i++) {
    const flag = args[i]!;
    if (!flags.has(flag)) return false;
    const value = flags.get(flag);
    if (value !== null && args[++i] !== value) return false;
    flags.delete(flag);
  }
  return flags.size === 0;
}

function checkStep(step: RuntimeSelection, student: StudentGroup, label: SupervisionRow | undefined, goldTarget: string,
  thresholds: FeatureThresholds, tensors: UnifiedTensors) {
  const { context, relationEvidence } = step;
  const candidates = context.candidateGroup.candidates;
  const gold = candidates.find(candidate => candidate.candidateRef === label?.goldAllowedCandidateRefs[0]);
  const choices = candidates.map(candidate => candidate.optionSemantics);
  const control = choices.join("|");
  assertReceipt(label?.partition === "TRAIN" && !label.labelMissing && label.goldAllowedCandidateRefs.length === 1 && gold
    && "requestRef" in label && "stepId" in label && label.requestRef === context.requestRef && label.stepId === context.stepId
    && (relationEvidence
      ? gold.optionSemantics === "judge=true" && gold.targetRef === goldTarget && choices.at(-1) === "judge=unknown"
      : control === "observe|DEFER" && gold.optionSemantics === "observe"
        || control === "RETURN|DEFER" && gold.optionSemantics === "RETURN"
        || control === "DEFER" && gold.optionSemantics === "DEFER"),
  `Rust value observation without scoped gold: ${student.group_id}`);
  const vectors = encodeRustValueRelationStep(context, thresholds, relationEvidence);
  const scored = scoreTsJsSymbolGroup(vectors, tensors);
  const selected = candidates.find(candidate => candidate.candidateRef === scored.selected?.candidateRef);
  assertReceipt(isDeepStrictEqual(step.vectors, vectors) && isDeepStrictEqual(step.rawScores, scored.scores)
    && step.selected === (selected?.optionSemantics ?? null) && step.selectedTarget === (selected?.targetRef ?? null)
    && step.reason === scored.reason, `Rust value selection differs from the recorded cold forward: ${student.group_id}`);
  assertReceipt(isDeepStrictEqual(student.candidates, candidates.map((candidate, i) => ({
    candidateRef: candidate.candidateRef, optionSemantics: candidate.optionSemantics, candidateKind: candidate.candidateKind,
    input: vectors[i]!.vector, missingMode: vectors[i]!.missingMode,
  }))), `Rust value rows differ from the actual candidate set: ${student.group_id}`);
}

function executionValue(proof: OracleExecution): number {
  assertReceipt(proof.compiler.exit === 0 && proof.execution.exit === 0 && Number.isSafeInteger(proof.readValue)
    && /^\d+\n$/u.test(proof.execution.stdout) && Number(proof.execution.stdout) === proof.readValue,
  "Rust value witness requires an actual integer read from a compiled fixture");
  return proof.readValue;
}

export async function requireRustValueFitReceipts(path: string | undefined, oraclePath: string | undefined, student: readonly StudentGroup[],
  labels: ReadonlyMap<string, SupervisionRow>, thresholds: FeatureThresholds, frozenPath: string, tensors: UnifiedTensors) {
  assertReceipt(path && oraclePath, "Rust value training requires captured observations and independent witnesses");
  try {
    const [raw, rawOracle] = await Promise.all([readFile(resolve(path), "utf8"), readFile(resolve(oraclePath), "utf8")]);
    const captures = raw.split(/\r?\n/u).filter(row => row.trim()).map(row => JSON.parse(row) as Capture);
    const oracle = rawOracle.split(/\r?\n/u).filter(row => row.trim()).map(row => JSON.parse(row) as Oracle);
    const expected = new Map(oracle.map(witness => [witness.requestRef, witness]));
    const pending = new Map<string, StudentGroup[]>();
    for (const group of student) {
      const request = pending.get(group.requestRef) ?? [];
      request.push(group);
      pending.set(group.requestRef, request);
    }
    assertReceipt(captures.length > 0 && captures.length === pending.size && oracle.length === captures.length
      && expected.size === oracle.length, "Rust value request count differs from retained captures and witnesses");
    for (const capture of captures) {
      const { nnCode, requestRef } = capture;
      const { request, model, trace, modelSelections, status } = nnCode.stdout;
      assertReceipt(model && "observation" in trace && "retainedSource" in trace, `Rust value training source was not retained: ${requestRef}`);
      const { retainedSource, observation } = trace;
      const [first, latest] = trace.reads;
      const groups = pending.get(requestRef);
      const bytes = Buffer.from(capture.source, "utf8");
      assertReceipt(nnCode.stdout.schema === "nnanything.nn-code.rust-value-relation.v1"
        && (status === "achieved" && nnCode.exit === 0 || status === "incomplete" && nnCode.exit === 2)
        && model.modelId === RUST_VALUE_RELATION_MODEL_ID && model.encoderVersion === thresholds.encoderVersion
        && model.version === rustValueRelationFrozenVersion(thresholds.encoderVersion) && !model.diagnostic && model.packageRef === resolve(frozenPath)
        && request.direction === "origin" && capture.partition === "TRAIN" && trace.validSource
        && groups?.length === 3 && modelSelections.length === 3 && observation?.status === "observed"
        && trace.reads.length === 2 && first && latest && first.runId !== latest.runId
        && trace.sourceReceipt === first.runId && trace.freshnessReceipt === latest.runId
        && retainedSource?.receipt === first.runId && retainedSource.file === request.file && retainedSource.text === capture.source
        && first.complete && latest.complete && first.file === request.file && latest.file === request.file
        && first.bytesRead === bytes.length && latest.bytesRead === bytes.length && isDeepStrictEqual(first.identity, latest.identity)
        && captureMatchesCommand(nnCode.argv, request, retainedSource.repo, frozenPath),
      `Rust value request differs from the frozen source or command: ${requestRef}`);
      const { anchor, events, caller } = observation;
      const expectedStart = sourceRanges(bytes).point(request.line, request.column);
      assertReceipt(caller?.sourceReceipt === first.runId && anchor?.kind === "bare_path" && anchor.role === "rvalue"
        && anchor.sourceReceipt === first.runId && anchor.span.startByte === expectedStart
        && rustIdentifierName(anchor.spelling) === rustIdentifierName(request.name)
        && bytes.subarray(anchor.span.startByte, anchor.span.endByte).toString("utf8") === anchor.spelling
        && events.every(event => event.sourceReceipt === first.runId && event.span.startByte >= caller.bodySpan.startByte
          && event.span.startByte < event.span.endByte && event.span.endByte <= caller.bodySpan.endByte),
      `Rust value evidence does not locate the requested read: ${requestRef}`);
      const facts = rustValueWriteFacts(events, anchor);
      const witness = expected.get(requestRef);
      assertReceipt(witness && witness.partition === capture.partition && witness.sourceGroup === capture.sourceGroup
        && witness.compiler.exit === 0 && witness.anchorHirId && witness.compiler.stdout.includes(witness.anchorHirId)
        && witness.effects.length === facts.writes.length, `Rust value witness mismatches the retained request: ${requestRef}`);
      const base = executionValue(witness.baseline);
      const feeds = facts.writes.flatMap((write, index) => {
        const row = witness.effects[index]!;
        const rhs = write.rhsSpan!;
        const mutated = Buffer.from(row.replacementSource, "utf8");
        const start = rhs.startByte;
        const end = rhs.endByte;
        const remaining = bytes.length - end;
        const replacement = mutated.subarray(start, mutated.length - remaining).toString("utf8");
        const value = executionValue(row.counterfactual);
        const target = JSON.stringify([write.span.startByte, write.span.endByte]);
        assertReceipt(row.targetRef === target && mutated.subarray(0, start).equals(bytes.subarray(0, start))
          && mutated.subarray(mutated.length - remaining).equals(bytes.subarray(end))
          && /^\d+$/u.test(replacement) && replacement !== bytes.subarray(start, end).toString("utf8")
          && row.localHirId && witness.compiler.stdout.includes(row.localHirId)
          && row.feedsRead === (value !== base)
          && (!row.feedsRead || row.localHirId === witness.anchorHirId && value === Number(replacement)),
        `Rust value counterfactual differs from one retained RHS: ${requestRef}`);
        return row.feedsRead ? [target] : [];
      });
      assertReceipt(feeds.length === 1 && feeds[0] === witness.goldTargetRef, `Rust value witness did not identify one write: ${requestRef}`);
      const [readDecision, relationDecision, terminal] = modelSelections as [RuntimeSelection, RuntimeSelection, RuntimeSelection];
      assertReceipt(readDecision.selected === "observe" && readDecision.relationEvidence === null && terminal.relationEvidence === null
        && isDeepStrictEqual(relationDecision.relationEvidence, { ...facts, anchor }) && facts.writes.length > 0
        && isDeepStrictEqual(relationDecision.context.candidateGroup.candidates.map(row => row.targetRef),
          [...facts.writes.map(write => JSON.stringify([write.span.startByte, write.span.endByte])), null]),
      `Rust value group does not cover the retained write candidates: ${requestRef}`);
      for (const [index, group] of groups.entries()) {
        const step = modelSelections[index]!;
        const context = step.context;
        const receipt = index === 0 ? null : first.runId;
        assertReceipt(group.partition === "TRAIN" && group.language === "rust" && group.sourceGroup === capture.sourceGroup
          && context.requestRef === requestRef && context.stepId === `${requestRef}:step:${index}`
          && context.stepId === group.stepId && context.contextId === group.stepContextRef
          && context.candidateGroup.candidateGroupRef === group.candidateGroupRef
          && context.candidateGroup.count === context.candidateGroup.candidates.length
          && context.candidateGroup.enumeration === "complete" && context.action.receiptRef === receipt
          && isDeepStrictEqual(group.evidenceRefs, receipt ? [receipt] : []),
        `Rust value step is not bound to the actual read and decision: ${group.group_id}`);
        checkStep(step, group, labels.get(group.group_id), witness.goldTargetRef, thresholds, tensors);
      }
      pending.delete(requestRef);
    }
  } catch (error) {
    if (error instanceof UnifiedTrainDataError) throw error;
    throw new UnifiedTrainDataError(`Rust value observation binding failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}
