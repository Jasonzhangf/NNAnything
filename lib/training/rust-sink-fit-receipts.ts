import { readFile } from "node:fs/promises";
import { basename, isAbsolute, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { sourceRanges } from "../adapters/cli/rust-body-syntax.js";
import { encodeRustValueRelationStep } from "../adapters/cli/rust-value-relation.js";
import { requireRustSinkResources, type runRustValueSink } from "../adapters/cli/rust-value-sink.js";
import { rustIdentifierName } from "../adapters/cli/rust-source-observation.js";
import { scoreTsJsSymbolGroup } from "../adapters/cli/tsjs-symbol-candidate-evidence.js";
import type { UnifiedRunnerCorpusConfig } from "./l2-standard-runner.js";
import {
  loadUnifiedModelPackageFromFile, RUST_VALUE_RELATION_MODEL_ID, RUST_VALUE_SCOPE_ENCODER_VERSION, RUST_VALUE_SCOPE_TRAINED_VERSION,
  RUST_VALUE_SINK_DIAGNOSTIC_VERSION, RUST_VALUE_SINK_ENCODER_VERSION, RUST_VALUE_SINK_MODEL_ID,
  RUST_VALUE_SINK_SCOPE_DIAGNOSTIC_VERSION, RUST_VALUE_SINK_SCOPE_ENCODER_VERSION,
} from "./unified-model-package.js";
import type { StudentGroup } from "./unified-student-converter.js";
import type { SupervisionRow } from "./unified-supervision-converter.js";
import { loadFeatureThresholdsFromFile, loadMissingModeTableFromFile } from "./unified-thresholds.js";
import { UnifiedTrainDataError } from "./unified-train-config.js";

type SinkRun = Extract<Awaited<ReturnType<typeof runRustValueSink>>, { originModel: unknown }>;
type Capture = { partition: string; sourceGroup: string; requestRef: string; source: string; replayOf?: string;
  nnCode: { argv: string[]; exit: number; stdout: SinkRun } };
type Oracle = { partition: string; sourceGroup: string; requestRef: string; source: string; root: [number, number]; rhs: [number, number];
  hir: { exit: number; stdout: string }; executions: readonly { compilerExit: number; exit: number; values: readonly number[] }[];
  reads: readonly { span: [number, number]; localHirId: string; feeds: boolean }[] };

const actions = ["observe", "inspect_read", "RETURN", "DEFER"];
const stages = ["root", "choose_read", "terminal"];
const readLimit = 16;
const groupLimit = 34;

function requireReceipt(condition: unknown, message: string): asserts condition {
  if (!condition) throw new UnifiedTrainDataError(message);
}

function spanRef(span: { startByte: number; endByte: number }) {
  return JSON.stringify([span.startByte, span.endByte]);
}

async function readRows<Row>(path: string) {
  return (await readFile(resolve(path), "utf8")).split(/\r?\n/u).filter(line => line.trim()).map(line => JSON.parse(line) as Row);
}

function commandMatches(argv: readonly string[], request: SinkRun["request"], repo: string, selector: string, origin: string) {
  const [binary, command, ...args] = argv;
  if (!binary || !isAbsolute(binary) || basename(binary) !== "nn-code" || command !== "value-flow" || !isAbsolute(repo)) return false;
  const flags = new Map([
    ["--language", "rust"], ["--repo", repo], ["--scope", request.file], ["--anchor-file", request.file],
    ["--anchor-symbol", request.name], ["--anchor-line", String(request.line)], ["--anchor-column", String(request.column)],
    ["--direction", "sink"], ["--sink-selector-package", selector], ["--model-package", origin], ["--result-mode", request.resultMode],
    ["--capture-source", null], ["--no-log", null],
  ]);
  for (let index = 0; index < args.length; index++) {
    const flag = args[index]!;
    if (!flags.has(flag)) return false;
    const value = flags.get(flag);
    if (value !== null && value !== args[++index]) return false;
    flags.delete(flag);
  }
  return flags.size === 0;
}

function requireRustSinkEncoderReplay(current: Capture, previous: Capture | undefined) {
  const result = current.nnCode.stdout;
  requireReceipt(previous?.partition === "TRAIN" && previous.source === current.source && previous.sourceGroup === current.sourceGroup
    && previous.nnCode.stdout.model.encoderVersion === RUST_VALUE_SINK_ENCODER_VERSION
    && isDeepStrictEqual(previous.nnCode.stdout.request, result.request)
    && previous.nnCode.exit === current.nnCode.exit, "Rust sink v2 source or request differs from its original observation");
  const reference = previous.nnCode.stdout;
  const originalSteps = reference.modelSelections.map(step => ({
    stage: step.stage, selected: step.selected, reason: step.reason, vectors: step.vectors.map(row => {
      const vector = [...row.vector];
      vector[18] = vector[19] = 0;
      return { ...row, vector };
    }),
  }));
  requireReceipt(isDeepStrictEqual(result.modelSelections.map(({ stage, selected, reason, vectors }) =>
    ({ stage, selected, reason, vectors })), originalSteps), "Rust sink v2 selector groups differ beyond the two retired inputs");
  function originDecisions(observation: SinkRun) {
    return observation.originSelections.map(step => ({
      span: step.relationEvidence?.anchor.span,
      selected: step.selected,
      target: step.selectedTarget,
      reason: step.reason,
      vectors: step.vectors.map(row => ({ ...row, candidateRef: row.candidateRef.slice(step.context.stepId.length) })),
      rawScores: step.rawScores.map(row => ({ ...row, candidateRef: row.candidateRef.slice(step.context.stepId.length) })),
    }));
  }
  function outcomes(observation: SinkRun) {
    const { trace } = observation;
    return { status: observation.status, outcome: observation.outcome, reason: observation.reasonCode, coverage: trace.coverage,
      unknownTail: trace.unknownTail, terminal: trace.terminal, firstGap: trace.firstGap,
      dispositions: trace.dispositions.map(row => "token" in row ? {
        span: row.token.span, disposition: row.disposition, reason: row.reasonCode, rhs: row.write?.rhsSpan,
      } : null) };
  }
  requireReceipt(isDeepStrictEqual(originDecisions(result), originDecisions(reference))
    && isDeepStrictEqual(outcomes(result), outcomes(reference)), "Rust sink v2 origin scoring or observed outcome differs from its original observation");
}

export async function requireRustSinkFitReceipts(
  corpus: UnifiedRunnerCorpusConfig,
  student: readonly StudentGroup[],
  labels: ReadonlyMap<string, SupervisionRow>,
  encoderVersion: string,
  thresholdsPath: string,
) {
  const reduced = encoderVersion === RUST_VALUE_SINK_SCOPE_ENCODER_VERSION;
  const diagnosticVersion = reduced ? RUST_VALUE_SINK_SCOPE_DIAGNOSTIC_VERSION : RUST_VALUE_SINK_DIAGNOSTIC_VERSION;
  const { rustSinkObservationRowsPath, rustSinkOracleRowsPath, rustSinkDiagnosticPackagePaths, rustSinkOriginPackagePath,
    rustSinkPreviousObservationRowsPath } = corpus;
  requireReceipt(rustSinkObservationRowsPath && rustSinkOracleRowsPath && Array.isArray(rustSinkDiagnosticPackagePaths)
    && rustSinkDiagnosticPackagePaths.length > 0 && rustSinkOriginPackagePath, "Rust sink requires captured public CLI groups and independent witnesses");
  const [captures, witnesses, origin, ...diagnostics] = await Promise.all([
    readRows<Capture>(rustSinkObservationRowsPath),
    readRows<Oracle>(rustSinkOracleRowsPath),
    loadUnifiedModelPackageFromFile(resolve(rustSinkOriginPackagePath)),
    ...rustSinkDiagnosticPackagePaths.map(path => loadUnifiedModelPackageFromFile(resolve(path))),
  ]);
  requireReceipt(origin.package.modelId === RUST_VALUE_RELATION_MODEL_ID && origin.package.version === RUST_VALUE_SCOPE_TRAINED_VERSION
    && origin.package.encoderVersion === RUST_VALUE_SCOPE_ENCODER_VERSION, "Rust sink receipts require the qualified origin package");
  const originThresholds = await loadFeatureThresholdsFromFile(origin.resolvedResources.thresholdsPath, origin.package.encoderVersion);
  if (reduced) {
    await requireRustSinkResources(thresholdsPath, corpus.missingModeTablePath, encoderVersion);
    await Promise.all(diagnostics.map(({ resolvedResources }) =>
      requireRustSinkResources(resolvedResources.thresholdsPath, resolvedResources.missingModeTablePath, encoderVersion)));
  } else {
    await loadMissingModeTableFromFile(resolve(corpus.missingModeTablePath));
  }
  const diagnosticModels = new Map(diagnostics.map(loaded => [loaded.packagePath, loaded]));
  requireReceipt(diagnosticModels.size === diagnostics.length && diagnostics.every(({ package: pkg }) =>
    pkg.modelId === RUST_VALUE_SINK_MODEL_ID && pkg.version === diagnosticVersion
    && pkg.encoderVersion === encoderVersion), "Rust sink intake requires explicit, distinct selector diagnostic packages");
  const preceding = reduced && rustSinkPreviousObservationRowsPath ? await readRows<Capture>(rustSinkPreviousObservationRowsPath) : [];
  const earlierByRequest = new Map(preceding.map(capture => [capture.requestRef, capture]));
  const mappedRequests = new Set(captures.map(capture => capture.replayOf));
  requireReceipt(!reduced || (preceding.length === 15 && captures.length === preceding.length
    && !mappedRequests.has(undefined) && mappedRequests.size === preceding.length
    && preceding.length === earlierByRequest.size && student.length === 68),
  "Rust sink v2 must retain each original request and all groups exactly once");
  const oracleByRequest = new Map(witnesses.map(witness => [witness.requestRef, witness]));
  const groupsByRequest = new Map<string, Map<string, StudentGroup>>();
  for (const group of student) {
    const byStep = groupsByRequest.get(group.requestRef) ?? new Map<string, StudentGroup>();
    requireReceipt(!byStep.has(group.stepId), "duplicate Rust sink decision group");
    byStep.set(group.stepId, group);
    groupsByRequest.set(group.requestRef, byStep);
  }
  requireReceipt(captures.length > 0 && captures.length === groupsByRequest.size && oracleByRequest.size === captures.length
    && captures.length === new Set(captures.map(capture => capture.requestRef)).size,
  "Rust sink groups, requests and independent witnesses differ");

  for (const capture of captures) {
    const { source, sourceGroup, requestRef, nnCode } = capture;
    const result = nnCode.stdout;
    const { model, request, root, trace, modelSelections, originSelections } = result;
    const witness = oracleByRequest.get(requestRef);
    const groups = groupsByRequest.get(requestRef);
    const diagnostic = diagnosticModels.get(model.packageRef);
    const bytes = Buffer.from(source);
    const [first, newest] = trace.reads;
    const retained = trace.retainedSource;
    requireReceipt(capture.partition === "TRAIN" && diagnostic && model.diagnostic && model.version === diagnostic.package.version
      && model.encoderVersion === diagnostic.package.encoderVersion && model.modelId === diagnostic.package.modelId
      && result.originModel.packageRef === origin.packagePath && result.originModel.version === origin.package.version
      && result.originModel.encoderVersion === origin.package.encoderVersion
      && result.schema === "nnanything.nn-code.rust-value-sink.v1" && trace.validSource && trace.legality?.legal
      && (result.status === "achieved" && nnCode.exit === 0 || result.status === "incomplete" && nnCode.exit === 2)
      && request.direction === "sink" && (request.resultMode === "one" || request.resultMode === "all")
      && retained && retained.text === source && retained.file === request.file && retained.receipt === trace.sourceReceipt
      && commandMatches(nnCode.argv, request, retained.repo, diagnostic.packagePath, origin.packagePath)
      && trace.reads.length === 2 && first?.complete && newest?.complete && first.runId === trace.sourceReceipt
      && newest.runId === trace.freshnessReceipt && first.runId !== newest.runId
      && first.bytesRead === bytes.length && newest.bytesRead === bytes.length && isDeepStrictEqual(first.identity, newest.identity)
      && root && root.sourceReceipt === trace.sourceReceipt && root.effectEnd === root.write.rhsSpan?.endByte
      && sourceRanges(bytes).point(request.line, request.column) === root.token.startByte
      && rustIdentifierName(bytes.subarray(root.token.startByte, root.token.endByte).toString("utf8")) === rustIdentifierName(request.name),
    `Rust sink source, command or model receipt mismatch: ${requestRef}`);
    requireReceipt(witness && witness.partition === "TRAIN" && witness.sourceGroup === sourceGroup && witness.source === source
      && spanRef(root.token) === JSON.stringify(witness.root) && witness.hir.exit === 0 && witness.hir.stdout.length > 0
      && (!reduced || spanRef(root.write.rhsSpan!) === JSON.stringify(witness.rhs))
      && witness.executions.length === 3 && witness.executions.every(item => item.compilerExit === 0 && item.exit === 0
        && item.values.length === witness.reads.length && item.values.every(value => Number.isSafeInteger(value))),
    `Rust sink independent source witness is incomplete: ${requestRef}`);
    requireReceipt(groups && groups.size === modelSelections.length && modelSelections.length > 1
      && modelSelections[0]?.stepRef === requestRef + ":sink:0", `Rust sink selector receipt is incomplete: ${requestRef}`);
    const truth = new Map(witness.reads.map(read => [JSON.stringify(read.span), read]));
    requireReceipt(truth.size === witness.reads.length && witness.reads.every((read, index) => {
      const [base, firstChange, secondChange] = witness.executions.map(execution => execution.values[index]);
      return read.localHirId.length > 0 && witness.hir.stdout.includes(read.localHirId) &&
        (read.feeds ? firstChange === 171 && secondChange === 191 : base === firstChange && base === secondChange);
    }), `Rust sink independent RHS intervention mismatch: ${requestRef}`);

    const admitted = trace.dispositions.filter(read => "ordinal" in read);
    const excludedFirst = trace.dispositions.filter(read => "disposition" in read && read.disposition === "excluded_before_effect");
    requireReceipt(trace.coverage !== "unassessed" && admitted.length === trace.admittedReads && admitted.length <= readLimit
      && excludedFirst.length + admitted.length + trace.omittedReads === trace.enumeratedReads
      && excludedFirst.every(read => read.token.span.endByte <= root.effectEnd)
      && admitted.every(read => read.token.span.startByte >= root.effectEnd && read.token.sourceReceipt === retained.receipt)
      && trace.scoredGroups === originSelections.length + modelSelections.length && trace.scoredGroups <= groupLimit,
    `Rust sink admitted reads differ from the retained source: ${requestRef}`);
    const pending = new Map(admitted.map(read => [spanRef(read.token.span), read] as const));
    requireReceipt(admitted.length === pending.size, "duplicate Rust sink read span");
    let verified = 0;
    let excluded = 0;
    let unresolved = 0;
    let joint = 0;

    for (const [index, step] of modelSelections.entries()) {
      const beforeRoot = index === 0;
      const remaining = groupLimit - index - joint;
      const complete = pending.size === 0 && unresolved === 0 && trace.coverage === "complete";
      const returnAllowed = !beforeRoot && (complete || request.resultMode === "one" && verified > 0);
      const inspect = !beforeRoot && pending.size > 0 && remaining >= 3;
      const keys = beforeRoot ? ["observe"] : inspect ? [...pending.keys()].map(ref => "inspect_read@" + ref) : [];
      if (returnAllowed) keys.push("RETURN");
      keys.push("DEFER");
      const stage = beforeRoot ? "root" : inspect ? "choose_read" : "terminal";
      const group = groups.get(step.stepRef);
      const label = group && labels.get(group.group_id);
      const gold = beforeRoot ? "observe" : returnAllowed ? "RETURN" : inspect ? keys[0] : "DEFER";
      const vectors = keys.map((candidateRef) => {
        const [action, target] = candidateRef.split("@");
        const read = target && pending.get(target);
        const vector = new Array<number>(64).fill(0);
        vector[actions.indexOf(action!)] = 1;
        vector[4 + stages.indexOf(stage)] = 1;
        if (read) {
          const span = read.token.span;
          const block = read.token.blockSpan;
          const write = root.write;
          vector[16] = (span.startByte - root.effectEnd) / bytes.length;
          vector[17] = read.ordinal / readLimit;
          if (!reduced) {
            vector[18] = Number(block.startByte <= write.span.startByte && write.span.endByte <= block.endByte);
            vector[19] = Number(write.blockSpan.startByte <= span.startByte && span.endByte <= write.blockSpan.endByte);
          }
        }
        if (!beforeRoot) {
          vector[20] = pending.size / readLimit;
          vector[21] = verified / readLimit;
          vector[22] = Math.min(readLimit, excludedFirst.length + excluded) / readLimit;
          vector[23] = unresolved / readLimit;
          vector[24] = Number(trace.coverage === "complete");
        }
        vector[25] = remaining / groupLimit;
        vector[26] = Number(request.resultMode === "one");
        return { candidateRef, vector, missingMode: [] };
      });
      const actual = scoreTsJsSymbolGroup(vectors, diagnostic.package.tensors);
      requireReceipt(group && group.language === "rust" && group.partition === "TRAIN" && group.sourceGroup === sourceGroup
        && step.stepRef === requestRef + ":sink:" + index && step.stage === stage && label && !label.labelMissing
        && "requestRef" in label && "stepId" in label && label.requestRef === requestRef && label.stepId === step.stepRef
        && isDeepStrictEqual(label.goldAllowedCandidateRefs, [gold]) && isDeepStrictEqual(step.vectors, vectors)
        && actual.reason === step.reason && (actual.selected?.candidateRef ?? null) === step.selected && isDeepStrictEqual(actual.scores, step.rawScores)
        && isDeepStrictEqual(group.candidates, vectors.map(row => ({
          candidateRef: row.candidateRef, optionSemantics: row.candidateRef,
          candidateKind: row.candidateRef === "observe" || row.candidateRef.startsWith("inspect_read@") ? "action" : "control",
          input: row.vector, missingMode: row.missingMode,
        }))), `Rust sink group differs from the actual decision and pre-action target: ${step.stepRef}`);
      if (step.selected?.startsWith("inspect_read@")) {
        const ref = step.selected.slice("inspect_read@".length);
        const read = pending.get(ref);
        const proof = truth.get(ref);
        const originStep = originSelections[joint];
        requireReceipt(read && read.decisionRef === step.stepRef && proof
          && originStep?.context.stepId === read.originDecisionRef
          && originStep.relationEvidence && isDeepStrictEqual(originStep.relationEvidence.anchor, read.token),
        `Rust sink observed read does not match its selected origin group: ${step.stepRef}`);
        const originVectors = encodeRustValueRelationStep(originStep.context, originThresholds, originStep.relationEvidence);
        const rankedOrigin = scoreTsJsSymbolGroup(originVectors, origin.package.tensors);
        const originChoice = originStep.context.candidateGroup.candidates.find(row => row.candidateRef === rankedOrigin.selected?.candidateRef);
        requireReceipt(isDeepStrictEqual(originStep.vectors, originVectors) && isDeepStrictEqual(originStep.rawScores, rankedOrigin.scores)
          && originStep.selected === (originChoice?.optionSemantics ?? null) && originStep.selectedTarget === (originChoice?.targetRef ?? null)
          && originStep.reason === rankedOrigin.reason && (read.write === null || spanRef(read.write.span) === originStep.selectedTarget),
        `Rust sink origin scoring differs from retained evidence: ${step.stepRef}`);
        pending.delete(ref);
        joint++;
        if (read.disposition === "verified_from_root") {
          requireReceipt(proof.feeds, `Rust sink independent oracle rejects its published edge: ${step.stepRef}`);
          verified++;
        } else if (read.disposition === "excluded_other_verified_write") {
          requireReceipt(!proof.feeds, `Rust sink independent oracle rejects its exclusion: ${step.stepRef}`);
          excluded++;
        } else {
          requireReceipt(read.disposition === "unresolved", `Rust sink selected read has no disposition: ${step.stepRef}`);
          unresolved++;
        }
      } else if (!beforeRoot) {
        requireReceipt(index === modelSelections.length - 1, `Rust sink work appeared after terminal selection: ${step.stepRef}`);
      }
    }
    requireReceipt(joint === originSelections.length, `Rust sink origin groups differ from actual selected reads: ${requestRef}`);
    if (reduced) requireRustSinkEncoderReplay(capture, earlierByRequest.get(capture.replayOf!));
  }
}
