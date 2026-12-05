import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { encodeSwiftQueryGroup, loadSwiftQueryPackage, type runSwiftQuery } from "../adapters/cli/swift-query-model.js";
import { scoreTsJsSymbolGroup } from "../adapters/cli/tsjs-symbol-candidate-evidence.js";
import type { UnifiedRunnerCorpusConfig } from "./l2-standard-runner.js";
import type { StudentGroup } from "./unified-student-converter.js";
import type { SupervisionRow } from "./unified-supervision-converter.js";
import { UnifiedTrainDataError } from "./unified-train-config.js";

type Capture = {
  sample: { case: string; family: string; operation: string; source: string; expected: string };
  gold: Record<string, string>;
  cli: { argv: string[]; exit: number; stdout: Awaited<ReturnType<typeof runSwiftQuery>> };
  independentCompiler: { argv: string[]; exit: number; stdout: string };
  passed: boolean;
};

function requireEvidence(ok: unknown, context: string): asserts ok {
  if (!ok) throw new UnifiedTrainDataError(`Swift source-query training evidence differs at ${context}`);
}

export async function requireSwiftQueryFitReceipts(corpus: UnifiedRunnerCorpusConfig, student: readonly StudentGroup[],
  labels: ReadonlyMap<string, SupervisionRow>, thresholdsPath: string) {
  requireEvidence(corpus.swiftQueryObservationRowsPath, "capture path");
  const [text, expectedThresholds] = await Promise.all([
    readFile(resolve(corpus.swiftQueryObservationRowsPath), "utf8"),
    readFile(resolve(thresholdsPath), "utf8").then(raw => JSON.parse(raw) as unknown),
  ]);
  const groups = new Map(student.map(group => [group.stepId, group]));
  const packages = new Map<string, ReturnType<typeof loadSwiftQueryPackage>>();
  const families = new Set<string>();
  for (const line of text.trim().split("\n")) {
    const capture = JSON.parse(line) as Capture | { stage: string };
    if ("stage" in capture) continue;
    const { sample, cli, independentCompiler } = capture;
    const report = cli.stdout;
    const pkg = cli.argv[cli.argv.indexOf("--model-package") + 1];
    requireEvidence(pkg && capture.passed && report.status === sample.expected && report.request.operation === sample.operation
      && cli.exit === (sample.expected === "achieved" ? 0 : 2)
      && independentCompiler.argv.includes("-dump-ast") && independentCompiler.stdout.includes('(source_file "<stdin>"')
      && !families.has(sample.family), sample.case);
    families.add(sample.family);
    const binding = packages.get(pkg) ?? loadSwiftQueryPackage(pkg);
    packages.set(pkg, binding);
    const { model, thresholds, tensors } = await binding;
    requireEvidence(model.diagnostic && isDeepStrictEqual(report.model, model)
      && thresholds.encoderVersion === model.encoderVersion
      && isDeepStrictEqual(thresholds, expectedThresholds), `${sample.case}/model`);
    requireEvidence(report.trace.reads.length === 2 && report.trace.reads.every(read =>
      "complete" in read && read.complete === true && "bytesRead" in read && read.bytesRead === Buffer.byteLength(sample.source)),
    `${sample.case}/read`);
    requireEvidence("compiler" in report.trace && (report.trace.compiler === null || report.trace.compiler.exit === independentCompiler.exit),
      `${sample.case}/compiler`);
    const expectedSteps = new Set(Object.keys(capture.gold));
    for (const step of report.modelSelections) {
      const group = groups.get(step.stepRef);
      const label = group && labels.get(group.group_id);
      const vectors = encodeSwiftQueryGroup(step.context, thresholds, step.features);
      const decision = scoreTsJsSymbolGroup(vectors, tensors);
      requireEvidence(group && label && group.language === "swift" && group.partition === "TRAIN" && label.partition === "TRAIN"
        && group.sourceGroup === sample.family && group.sampleId === sample.case && group.requestRef === step.context.requestRef
        && step.context.route.domain === "swift" && step.context.route.decisionKind === "R"
        && step.features.operation === sample.operation && expectedSteps.delete(step.stepRef)
        && isDeepStrictEqual(step.vectors, vectors) && isDeepStrictEqual(step.rawScores, decision.scores)
        && step.selected === (decision.selected?.candidateRef ?? null) && step.reason === decision.reason
        && isDeepStrictEqual(group.candidates, step.context.candidateGroup.candidates.map(({ candidateRef, optionSemantics, candidateKind }, index) =>
          ({ candidateRef, optionSemantics, candidateKind, input: vectors[index]!.vector, missingMode: vectors[index]!.missingMode })))
        && label.trainingEligible !== false && !label.labelMissing
        && isDeepStrictEqual(label.goldAllowedCandidateRefs, [capture.gold[step.stepRef]]),
      `${sample.case}/${step.features.stage}`);
      groups.delete(step.stepRef);
    }
    requireEvidence(expectedSteps.size === 0, `${sample.case}/unused supervision`);
  }
  requireEvidence(families.size === 20 && groups.size === 0, "complete fixed source families and groups");
}
