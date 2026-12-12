import { readFile } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { encodeCppLocalSinkGroup, type runCppLocalSink } from "../adapters/cli/cpp-local-sink-model.js";
import { loadCppQueryPackage } from "../adapters/cli/cpp-query-package.js";
import { cppAnchorByte, cppAstContainsNodeAt, type CppAstNode } from "../adapters/cli/cpp-retained-observation.js";
import { scoreTsJsSymbolGroup } from "../adapters/cli/tsjs-symbol-candidate-evidence.js";
import type { UnifiedRunnerCorpusConfig } from "./l2-standard-runner.js";
import { CPP_LOCAL_SINK_DIAGNOSTIC_VERSION, CPP_LOCAL_SINK_ENCODER_VERSION, CPP_LOCAL_SINK_MODEL_ID,
  CPP_LOCAL_SINK_INVARIANT_DIAGNOSTIC_VERSION, CPP_LOCAL_SINK_INVARIANT_ENCODER_VERSION,
  CPP_LOCAL_SINK_ORDER_DIAGNOSTIC_VERSION, CPP_LOCAL_SINK_ORDER_ENCODER_VERSION } from "./unified-model-package.js";
import type { StudentGroup } from "./unified-student-converter.js";
import type { SupervisionRow } from "./unified-supervision-converter.js";
import { UnifiedTrainDataError } from "./unified-train-config.js";
import { loadFeatureThresholdsFromFile } from "./unified-thresholds.js";

type Example = { case: string; family: string; source: string; write: string; read: string | null; readDelta: number;
  actual: number | null; changed?: number; mutateFrom?: string; mutateTo?: string; arms: string[] };
type Report = Extract<Awaited<ReturnType<typeof runCppLocalSink>>, { trace: { attestation: unknown } }>;
type Capture = { sample: Example; arm: string; gold: Record<string, string[]>; cli: { argv: string[]; exit: number; stdout: Report };
  oracle: { argv: string[]; exit: number; stdout: CppAstNode; rootWrite: CppAstNode; firstRead: CppAstNode | null;
    inspections: { source: string; observation: number; build: { exit: number }; runtime: { exit: number } }[] } };

function requireReceipt(value: unknown, message: string): asserts value {
  if (!value) throw new UnifiedTrainDataError(message);
}

export async function requireCppLocalSinkFitReceipts(corpus: UnifiedRunnerCorpusConfig, student: readonly StudentGroup[],
  labels: ReadonlyMap<string, SupervisionRow>, thresholdsPath: string,
  variant: "initial" | "order" | "scope" | "competition" | "block-order" | "invariant") {
  const { cppLocalSinkSourcePlanPath, cppLocalSinkObservationRowsPath, cppLocalSinkDiagnosticPackagePaths } = corpus;
  requireReceipt(cppLocalSinkSourcePlanPath && cppLocalSinkObservationRowsPath && cppLocalSinkDiagnosticPackagePaths?.length === 3,
    "C++ local sink requires the fixed source plan, captures and diagnostic packages");
  const encoderVersion = variant === "initial" ? CPP_LOCAL_SINK_ENCODER_VERSION
    : variant === "invariant" ? CPP_LOCAL_SINK_INVARIANT_ENCODER_VERSION : CPP_LOCAL_SINK_ORDER_ENCODER_VERSION;
  const diagnosticVersion = variant === "initial" ? CPP_LOCAL_SINK_DIAGNOSTIC_VERSION
    : variant === "invariant" ? CPP_LOCAL_SINK_INVARIANT_DIAGNOSTIC_VERSION : CPP_LOCAL_SINK_ORDER_DIAGNOSTIC_VERSION;
  const [rawPlan, rawCaptures, thresholds] = await Promise.all([
    readFile(resolve(cppLocalSinkSourcePlanPath), "utf8"), readFile(resolve(cppLocalSinkObservationRowsPath), "utf8"),
    loadFeatureThresholdsFromFile(resolve(thresholdsPath), encoderVersion),
  ]);
  const plan = JSON.parse(rawPlan) as Example[];
  const captures = new Map<string, Example>(plan.flatMap(sample => sample.arms.map(arm => [`${sample.case}:${arm}`, sample] as const)));
  const packages = new Map(await Promise.all(cppLocalSinkDiagnosticPackagePaths.map(async path => [
    basename(path, ".json"),
    await loadCppQueryPackage(path, CPP_LOCAL_SINK_MODEL_ID, encoderVersion, diagnosticVersion, []),
  ] as const)));
  const remaining = new Map(student.map(group => [group.stepId, group]));
  const counts = variant === "block-order" || variant === "invariant" ? { sources: 31, families: 30, captures: 53, groups: 115, rows: 269 }
    : variant === "competition" ? { sources: 23, families: 22, captures: 37, groups: 83, rows: 192 }
    : variant === "scope" ? { sources: 17, families: 16, captures: 25, groups: 59, rows: 131 }
    : { sources: 12, families: 11, captures: 15, groups: 39, rows: 84 };
  requireReceipt(plan.length === counts.sources && new Set(plan.map(sample => sample.family)).size === counts.families
    && captures.size === counts.captures && remaining.size === counts.groups
    && student.reduce((sum, group) => sum + group.candidates.length, 0) === counts.rows,
    "C++ local sink requires all fixed groups and candidates for the training recipe");
  for (const line of rawCaptures.trim().split("\n")) {
    const captured = JSON.parse(line) as Capture | { stage: string };
    if ("stage" in captured) continue;
    const { sample, arm, oracle, cli } = captured;
    const key = `${sample.case}:${arm}`;
    const diagnostic = packages.get(arm);
    requireReceipt(diagnostic && isDeepStrictEqual(captures.get(key), sample) && captures.delete(key), `invalid C++ local sink capture ${key}`);
    const { model, request, trace, modelSelections } = cli.stdout;
    const [opened, proposal, terminal] = modelSelections;
    const args = (flag: string) => cli.argv[cli.argv.indexOf(flag) + 1];
    const bytes = Buffer.from(sample.source);
    const writeAt = sample.source.indexOf(sample.write);
    const writeOffset = Buffer.byteLength(sample.source.slice(0, writeAt));
    const supported = sample.read !== null;
    const readAt = sample.read === null ? null : sample.source.indexOf(sample.read) + sample.readDelta;
    const readOffset = readAt === null ? null : Buffer.byteLength(sample.source.slice(0, readAt));
    const independentRead = readOffset === null ? null : `read@${readOffset}`;
    requireReceipt(writeAt >= 0 && cppAnchorByte(bytes, request.position) === writeOffset
      && request.direction === "sink" && request.maxDepth === 1 && cli.argv[1] === "value-flow"
      && args("--repo") === request.repo && args("--scope") === request.file && args("--anchor-file") === request.file
      && Number(args("--anchor-line")) === request.position.line && Number(args("--anchor-column")) === request.position.column
      && args("--language") === "cpp" && args("--direction") === "sink" && args("--max-depth") === "1"
      && args("--model-package") === diagnostic.model.packageRef && isDeepStrictEqual(model, diagnostic.model)
      && isDeepStrictEqual(thresholds, diagnostic.thresholds) && oracle.exit === 0 && oracle.argv.includes("-ast-dump=json")
      && cppAstContainsNodeAt(oracle.stdout, oracle.rootWrite, writeOffset)
      && trace.compiler?.exit === 0 && trace.observed?.write?.token.startByte === writeOffset && trace.reads.length === 2
      && trace.reads.every(read => read.complete && "bytesRead" in read && read.bytesRead === bytes.length)
      && modelSelections.length === 3 && opened?.stage === "observe" && opened.selected === "observe"
      && proposal?.stage === "read" && proposal.receipt === trace.reads[0]?.receipt && terminal?.stage === "terminal",
    `C++ sink lacks its actual source, compiler and model decision path: ${key}`);
    if (supported) {
      requireReceipt(oracle.firstRead?.referencedDecl?.id && readOffset !== null
        && cppAstContainsNodeAt(oracle.stdout, oracle.firstRead, readOffset)
        && oracle.firstRead.referencedDecl.id === (oracle.rootWrite.referencedDecl?.id ?? oracle.rootWrite.id)
        && oracle.inspections.length === 2 && sample.actual !== sample.changed
        && oracle.inspections[0]?.observation === sample.actual && oracle.inspections[1]?.observation === sample.changed
        && oracle.inspections.every(row => row.build.exit === 0 && row.runtime.exit === 0 && row.source.includes(`witness==(${row.observation})?`))
        && typeof sample.mutateTo === "string" && oracle.inspections[1]?.source.includes(sample.mutateTo)
        && trace.observed.candidates.some(read => read.ref === independentRead && read.token.startByte === readOffset),
      `C++ sink has no independent first-read identity and real write intervention: ${key}`);
    } else {
      requireReceipt(oracle.firstRead === null && oracle.inspections.length === 0, `C++ sink unknown must preserve the unresolved oracle: ${key}`);
    }
    const attested = trace.attestation;
    const verified = attested?.reason === null;
    requireReceipt((!verified || supported && attested.read.ref === independentRead)
      && (!attested || attested.read.ref === proposal.selected && attested.receipt === `${proposal.stepRef}:attestation`)
      && terminal.receipt === (attested?.receipt ?? null)
      && terminal.context.evaluation.conditionStates[0]?.state === (verified ? "satisfied" : "unsatisfied")
      && cli.exit === (verified && terminal.selected === "RETURN" ? 0 : 2), `C++ sink terminal ignores actual consumer attestation: ${key}`);
    const retainedLabels = new Set(Object.keys(captured.gold));
    for (const [index, step] of modelSelections.entries()) {
      const vectors = encodeCppLocalSinkGroup(step.context, thresholds, step.stage === "read" ? trace.observed : null, bytes.length);
      const decision = scoreTsJsSymbolGroup(vectors, diagnostic.tensors);
      requireReceipt(isDeepStrictEqual(vectors, step.vectors) && isDeepStrictEqual(decision.scores, step.rawScores)
        && (decision.selected?.candidateRef ?? null) === step.selected
        && step.previousStepRef === (modelSelections[index - 1]?.stepRef ?? null),
      `C++ sink learner projection or actual scores differ: ${key}/${step.stage}`);
      if (arm !== sample.arms[0] && step.stage !== "terminal") continue;
      const possible = vectors.filter(row => row.candidateRef.startsWith("read@") && row.vector[47] === 1 && row.vector[60] === 0)
        .map(row => row.candidateRef);
      const allowed = step.stage === "observe" ? ["observe"] : step.stage === "terminal" ? [verified ? "RETURN" : "DEFER"]
        : independentRead ? [independentRead] : possible.length ? possible : ["DEFER"];
      const group = remaining.get(step.stepRef);
      const label = group && labels.get(group.group_id);
      const encoded = step.context.candidateGroup.candidates.map(({ candidateRef, candidateKind, optionSemantics }, position) => ({
        candidateRef, candidateKind, optionSemantics, input: vectors[position]!.vector, missingMode: vectors[position]!.missingMode,
      }));
      requireReceipt(group && label && remaining.delete(step.stepRef) && retainedLabels.delete(step.stepRef)
        && group.sourceGroup === sample.family && group.sampleId === sample.case && group.requestRef === step.context.requestRef
        && group.candidateGroupRef === step.context.candidateGroup.candidateGroupRef && group.language === "cpp"
        && isDeepStrictEqual(group.candidates, encoded) && isDeepStrictEqual(captured.gold[step.stepRef], allowed)
        && !label.labelMissing && label.trainingEligible !== false && isDeepStrictEqual(label.goldAllowedCandidateRefs, allowed),
      `C++ sink training input or allowed set differs from actual evidence: ${key}/${step.stage}`);
    }
    requireReceipt(retainedLabels.size === 0, `C++ sink capture contains unused supervision: ${key}`);
  }
  requireReceipt(captures.keys().next().done && remaining.keys().next().done, "C++ sink requires all fixed captured episodes");
}
