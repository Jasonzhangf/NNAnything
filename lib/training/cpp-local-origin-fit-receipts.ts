import { readFile } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { encodeCppLocalOriginGroup, type runCppLocalOrigin } from "../adapters/cli/cpp-local-origin-model.js";
import { loadCppQueryPackage } from "../adapters/cli/cpp-query-package.js";
import { cppAnchorByte, cppAstContainsNodeAt, type CppAstNode } from "../adapters/cli/cpp-retained-observation.js";
import { scoreTsJsSymbolGroup } from "../adapters/cli/tsjs-symbol-candidate-evidence.js";
import type { UnifiedRunnerCorpusConfig } from "./l2-standard-runner.js";
import { CPP_LOCAL_ORIGIN_DIAGNOSTIC_VERSION, CPP_LOCAL_ORIGIN_ENCODER_VERSION, CPP_LOCAL_ORIGIN_MODEL_ID,
  CPP_LOCAL_ORIGIN_ORDER_DIAGNOSTIC_VERSION, CPP_LOCAL_ORIGIN_ORDER_ENCODER_VERSION } from "./unified-model-package.js";
import type { StudentGroup } from "./unified-student-converter.js";
import type { SupervisionRow } from "./unified-supervision-converter.js";
import { UnifiedTrainDataError } from "./unified-train-config.js";
import { loadFeatureThresholdsFromFile } from "./unified-thresholds.js";

type Example = { case: string; family: string; source: string; anchor: string; delta: number; target: string | null;
  actual: number | null; arms: string[] };
type Report = Extract<Awaited<ReturnType<typeof runCppLocalOrigin>>, { trace: { attestation: unknown } }>;
type Capture = { sample: Example; arm: string; gold: Record<string, string>; cli: { argv: string[]; exit: number; stdout: Report };
  oracle: { argv: string[]; exit: number; stdout: CppAstNode; read: CppAstNode; write: CppAstNode | null;
    runtime: { source: string; build: { argv: string[]; exit: number }; run: { argv: string[]; exit: number } } | null } };

function requireReceipt(value: unknown, message: string): asserts value {
  if (!value) throw new UnifiedTrainDataError(message);
}

type Intervention = { case: string; baseSource: string; observedBase: number; observedExpected: number;
  mutation: { from: string; to: string }; probeSource: string; compile: { exit: number }; execute: { exit: number } };

export async function requireCppLocalOriginFitReceipts(corpus: UnifiedRunnerCorpusConfig, student: readonly StudentGroup[],
  labels: ReadonlyMap<string, SupervisionRow>, thresholdsPath: string, variant: "initial" | "scope" | "order" = "initial") {
  const { cppLocalOriginSourcePlanPath, cppLocalOriginObservationRowsPath, cppLocalOriginDiagnosticPackagePaths,
    cppLocalOriginInterventionPath } = corpus;
  const counts = variant === "order" ? { diagnostics: 5, trainSources: 19, families: 17, captures: 25, groups: 63, rows: 143, changes: 15, tests: 27 }
    : variant === "scope" ? { diagnostics: 2, trainSources: 6, families: 4, captures: 7, groups: 19, rows: 46, changes: 6, tests: 11 }
      : { diagnostics: 4, trainSources: 13, families: 13, captures: 18, groups: 44, rows: 97, changes: 9, tests: 16 };
  const encoderVersion = variant === "order" ? CPP_LOCAL_ORIGIN_ORDER_ENCODER_VERSION : CPP_LOCAL_ORIGIN_ENCODER_VERSION;
  const diagnosticVersion = variant === "order" ? CPP_LOCAL_ORIGIN_ORDER_DIAGNOSTIC_VERSION : CPP_LOCAL_ORIGIN_DIAGNOSTIC_VERSION;
  requireReceipt(cppLocalOriginSourcePlanPath && cppLocalOriginObservationRowsPath && cppLocalOriginInterventionPath
    && cppLocalOriginDiagnosticPackagePaths?.length === counts.diagnostics,
    "C++ local origin requires its source plan and fixed actual diagnostic arms");
  const [rawPlan, rawCaptures, thresholds, rawInterventions] = await Promise.all([
    readFile(resolve(cppLocalOriginSourcePlanPath), "utf8"), readFile(resolve(cppLocalOriginObservationRowsPath), "utf8"),
    loadFeatureThresholdsFromFile(resolve(thresholdsPath), encoderVersion),
    readFile(resolve(cppLocalOriginInterventionPath), "utf8"),
  ]);
  const plan = JSON.parse(rawPlan) as Example[];
  const interventions = new Map<string, Intervention[]>();
  for (const line of rawInterventions.trim().split("\n")) {
    const record = JSON.parse(line) as Intervention | { stage: string };
    if ("stage" in record) continue;
    const sample = plan.find(item => item.case === record.case);
    requireReceipt(sample?.target && sample.source === record.baseSource && sample.actual === record.observedBase
      && record.compile.exit === 0 && record.execute.exit === 0 && record.probeSource.includes(`witness==${record.observedExpected}?`)
      && sample.source.includes(record.mutation.from) && record.probeSource.includes(record.mutation.to),
    `C++ origin requires a real intervention at its matched read point: ${record.case}`);
    const rows = interventions.get(record.case) ?? [];
    rows.push(record);
    interventions.set(record.case, rows);
  }
  requireReceipt(interventions.size === counts.changes && [...interventions.values()].reduce((count, rows) => count + rows.length, 0) === counts.tests,
    "C++ origin requires its fixed write effects and unchanged read controls");
  const captures = new Map<string, Example>(plan.flatMap(sample => sample.arms.map(arm => [`${sample.case}:${arm}`, sample] as const)));
  const packages = new Map(await Promise.all(cppLocalOriginDiagnosticPackagePaths.map(async path => [
    basename(path, ".json"),
    await loadCppQueryPackage(path, CPP_LOCAL_ORIGIN_MODEL_ID, encoderVersion, diagnosticVersion, []),
  ] as const)));
  const remaining = new Map(student.map(group => [group.stepId, group]));
  requireReceipt(plan.length === counts.trainSources && new Set(plan.map(sample => sample.family)).size === counts.families
    && captures.size === counts.captures && remaining.size === counts.groups
    && student.reduce((sum, group) => sum + group.candidates.length, 0) === counts.rows,
  "C++ local origin requires all fixed groups and candidates");
  for (const line of rawCaptures.trim().split("\n")) {
    const captured = JSON.parse(line) as Capture | { stage: string };
    if ("stage" in captured) continue;
    const { sample, arm, oracle, cli } = captured;
    const key = `${sample.case}:${arm}`;
    const diagnostic = packages.get(arm);
    requireReceipt(diagnostic && isDeepStrictEqual(captures.get(key), sample) && captures.delete(key), `invalid C++ origin capture ${key}`);
    const { model, request, trace, modelSelections } = cli.stdout;
    const [opened, proposal, terminal] = modelSelections;
    const args = (flag: string) => cli.argv[cli.argv.indexOf(flag) + 1];
    const bytes = Buffer.from(sample.source);
    const start = sample.source.indexOf(sample.anchor);
    const readOffset = Buffer.byteLength(sample.source.slice(0, start + sample.delta));
    const supported = sample.target !== null;
    const written = supported ? Buffer.byteLength(sample.source.slice(0, sample.source.indexOf(sample.target!))) : null;
    const independentWrite = written === null ? "DEFER" : `write@${written}`;
    requireReceipt(start >= 0 && cppAnchorByte(bytes, request.position) === readOffset
      && request.maxDepth === 1 && request.direction === "origin" && cli.argv[1] === "value-flow"
      && args("--repo") === request.repo && args("--anchor-file") === request.file && args("--scope") === request.file
      && Number(args("--anchor-line")) === request.position.line && Number(args("--anchor-column")) === request.position.column
      && args("--language") === "cpp" && args("--direction") === "origin" && args("--max-depth") === "1"
      && args("--model-package") === diagnostic.model.packageRef && isDeepStrictEqual(model, diagnostic.model)
      && isDeepStrictEqual(thresholds, diagnostic.thresholds) && oracle.exit === 0 && oracle.argv.includes("-ast-dump=json")
      && oracle.read.kind === "DeclRefExpr" && cppAstContainsNodeAt(oracle.stdout, oracle.read, readOffset)
      && trace.compiler?.exit === 0 && trace.observed && trace.reads.length === 2
      && trace.reads.every(read => read.complete && "bytesRead" in read && read.bytesRead === bytes.length)
      && modelSelections.length === 3 && opened?.stage === "observe" && opened.selected === "observe"
      && proposal?.stage === "write" && proposal.receipt === trace.reads[0]?.receipt && terminal?.stage === "terminal",
    `C++ origin lacks actual read, compiler and model phase evidence: ${key}`);
    if (supported) {
      const tests = interventions.get(sample.case);
      requireReceipt(oracle.write && written !== null && cppAstContainsNodeAt(oracle.stdout, oracle.write, written)
        && oracle.read.referencedDecl?.id && oracle.read.referencedDecl.id === (oracle.write.referencedDecl?.id ?? oracle.write.id)
        && oracle.runtime?.build.exit === 0 && oracle.runtime.run.exit === 0
        && oracle.runtime.source.includes(`observe_read(${bytes.toString("utf8", readOffset, readOffset + (oracle.read.range?.begin?.tokLen ?? 0))})`)
        && oracle.runtime.source.includes(`read_point==${sample.actual}?`)
        && tests?.[0]?.mutation.from.startsWith(sample.target!) && tests[0].observedExpected !== sample.actual
        && tests.slice(1).every(item => item.observedExpected === sample.actual)
        && trace.observed.read?.token.startByte === readOffset
        && trace.observed.candidates.some(write => write.ref === independentWrite && write.token.startByte === written),
      `C++ supported origin has no independent identity and runtime read witness: ${key}`);
    } else {
      requireReceipt(oracle.runtime === null && oracle.write === null, `C++ origin unsupported request must retain unknown truth: ${key}`);
    }
    const attestation = trace.attestation;
    const verified = attestation?.reason === null;
    requireReceipt((!verified || supported && attestation.write.ref === independentWrite)
      && (!attestation || attestation.write.ref === proposal.selected && attestation.receipt === `${proposal.stepRef}:attestation`)
      && terminal.receipt === (attestation?.receipt ?? null)
      && terminal.context.evaluation.conditionStates[0]?.state === (verified ? "satisfied" : "unsatisfied")
      && cli.exit === (verified && terminal.selected === "RETURN" ? 0 : 2),
    `C++ origin terminal does not reflect the attested write: ${key}`);
    const retainedLabels = new Set(Object.keys(captured.gold));
    for (const [index, step] of modelSelections.entries()) {
      const vectors = encodeCppLocalOriginGroup(step.context, thresholds, step.stage === "write" ? trace.observed : null, bytes.length);
      const decision = scoreTsJsSymbolGroup(vectors, diagnostic.tensors);
      requireReceipt(isDeepStrictEqual(vectors, step.vectors) && isDeepStrictEqual(decision.scores, step.rawScores)
        && (decision.selected?.candidateRef ?? null) === step.selected
        && step.previousStepRef === (modelSelections[index - 1]?.stepRef ?? null),
      `C++ origin raw vector or actual diagnostic scores disagree: ${key}/${step.stage}`);
      if (arm !== sample.arms[0] && step.stage !== "terminal") continue;
      const expected = step.stage === "observe" ? "observe" : step.stage === "write" ? independentWrite : verified ? "RETURN" : "DEFER";
      const possible = step.stage === "write" && !supported
        ? vectors.filter(row => row.candidateRef.startsWith("write@") && row.vector[47] === 1 && row.vector[60] === 0)
          .map(row => row.candidateRef) : [];
      const allowed = possible.length ? possible : [expected];
      const group = remaining.get(step.stepRef);
      const label = group && labels.get(group.group_id);
      const encoded = step.context.candidateGroup.candidates.map(({ candidateRef, candidateKind, optionSemantics }, position) => ({
        candidateRef, candidateKind, optionSemantics, input: vectors[position]!.vector, missingMode: vectors[position]!.missingMode,
      }));
      requireReceipt(group && label && remaining.delete(step.stepRef) && retainedLabels.delete(step.stepRef)
        && group.sourceGroup === sample.family && group.sampleId === sample.case && group.requestRef === step.context.requestRef
        && group.candidateGroupRef === step.context.candidateGroup.candidateGroupRef && group.language === "cpp"
        && isDeepStrictEqual(group.candidates, encoded) && captured.gold[step.stepRef] === expected
        && !label.labelMissing && label.trainingEligible !== false && isDeepStrictEqual(label.goldAllowedCandidateRefs, allowed),
      `C++ origin training input or allowed supervision differs from native evidence: ${key}/${step.stage}`);
    }
    requireReceipt(retainedLabels.size === 0, `C++ origin capture carries an unused label: ${key}`);
  }
  requireReceipt(captures.keys().next().done && remaining.keys().next().done, "C++ origin requires all captured requests and all groups");
}
