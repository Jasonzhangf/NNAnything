import { readFile } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { encodeCppDirectCallGroup, type runCppDirectCall } from "../adapters/cli/cpp-direct-call-model.js";
import { loadCppQueryPackage } from "../adapters/cli/cpp-query-package.js";
import { cppSourceSpan, type CppAstNode } from "../adapters/cli/cpp-retained-observation.js";
import { scoreTsJsSymbolGroup } from "../adapters/cli/tsjs-symbol-candidate-evidence.js";
import type { UnifiedRunnerCorpusConfig } from "./l2-standard-runner.js";
import {
  CPP_DIRECT_CALL_DIAGNOSTIC_VERSION, CPP_DIRECT_CALL_ENCODER_VERSION, CPP_DIRECT_CALL_MODEL_ID,
} from "./unified-model-package.js";
import type { StudentGroup } from "./unified-student-converter.js";
import type { SupervisionRow } from "./unified-supervision-converter.js";
import { UnifiedTrainDataError } from "./unified-train-config.js";
import { loadFeatureThresholdsFromFile } from "./unified-thresholds.js";

type Example = { case: string; family: string; source: string; needle: string; delta: number; disposition: string };
type Report = Awaited<ReturnType<typeof runCppDirectCall>>;
type Capture = { sample: Example; arm: string; gold: Record<"observe" | "select" | "terminal", string>;
  oracle: { argv: string[]; exit: number; stdout: CppAstNode };
  cli: { argv: string[]; exit: number; stdout: Report } };

function requireReceipt(value: unknown, message: string): asserts value {
  if (!value) throw new UnifiedTrainDataError(message);
}

function independentPosition(ast: CppAstNode, bytes: Buffer, offset: number) {
  const globals = (ast.inner ?? []).filter(node => node.kind === "FunctionDecl" && node.loc?.offset !== undefined);
  const definitions = globals.filter(node => node.inner?.some(child => child.kind === "CompoundStmt"));
  const matches: { token: NonNullable<ReturnType<typeof cppSourceSpan>>; binding: CppAstNode["referencedDecl"] }[] = [];
  function collect(node: CppAstNode) {
    if (node.kind === "CallExpr") {
      let leaf = node.inner?.[0];
      if (leaf?.kind === "ImplicitCastExpr") leaf = leaf.inner?.[0];
      if (leaf?.kind === "DeclRefExpr") {
        const token = cppSourceSpan(bytes, leaf.range?.begin, leaf.range?.end);
        if (token && token.startByte <= offset && offset < token.endByte) matches.push({ token, binding: leaf.referencedDecl });
      }
    }
    for (const child of node.inner ?? []) collect(child);
  }
  for (const definition of definitions) collect(definition);
  requireReceipt(matches.length <= 1, "independent C++ call token is ambiguous in TRAIN");
  const match = matches[0];
  const name = match && bytes.toString("utf8", match.token.startByte, match.token.endByte);
  const named = definitions.filter(node => node.name === name);
  const prototypes = globals.filter(node => node.name === name && !named.includes(node)).length;
  const shadow = match?.binding?.kind === "ParmVarDecl" || match?.binding?.kind === "VarDecl";
  const target = match?.binding?.kind === "FunctionDecl" && named.length === 1 && prototypes === 0
    && named[0]!.id === match.binding.id ? named[0] : undefined;
  return { match, name, definitions, named, prototypes, shadow, proposal: target ? `decl@${target.loc!.offset}` : "DEFER" };
}

export async function requireCppDirectCallFitReceipts(corpus: UnifiedRunnerCorpusConfig, student: readonly StudentGroup[],
  labels: ReadonlyMap<string, SupervisionRow>, thresholdsPath: string) {
  const { cppDirectCallSourcePlanPath: planPath, cppDirectCallObservationRowsPath: capturesPath,
    cppDirectCallDiagnosticPackagePaths: diagnosticPaths } = corpus;
  requireReceipt(planPath && capturesPath && diagnosticPaths?.length === 2, "C++ direct call requires its source plan and two diagnostic arms");
  const [planText, captureText, thresholds] = await Promise.all([
    readFile(resolve(planPath), "utf8"), readFile(resolve(capturesPath), "utf8"),
    loadFeatureThresholdsFromFile(resolve(thresholdsPath), CPP_DIRECT_CALL_ENCODER_VERSION),
  ]);
  const plan = JSON.parse(planText) as Example[];
  const packages = new Map(await Promise.all(diagnosticPaths.map(async path => [
    basename(path, ".json"),
    await loadCppQueryPackage(path, CPP_DIRECT_CALL_MODEL_ID, CPP_DIRECT_CALL_ENCODER_VERSION, CPP_DIRECT_CALL_DIAGNOSTIC_VERSION, []),
  ] as const)));
  const expectedCaptures = new Map(plan.map(example => [`${example.case}:continue`, example]));
  expectedCaptures.set("forward-worker:wrong-target", expectedCaptures.get("forward-worker:continue")!);
  const remaining = new Map(student.map(group => [group.stepId, group]));
  requireReceipt(plan.length === 16 && new Set(plan.map(item => item.family)).size === 13 && expectedCaptures.size === 17
    && remaining.size === 49 && student.reduce((sum, group) => sum + group.candidates.length, 0) === 124,
  "C++ direct call needs all fixed TRAIN sources and competing groups");
  for (const line of captureText.trim().split("\n")) {
    const capture = JSON.parse(line) as Capture | { stage: string };
    if ("stage" in capture) continue;
    const { sample, arm, cli, oracle } = capture;
    const key = `${sample.case}:${arm}`;
    const diagnostic = packages.get(arm);
    requireReceipt(isDeepStrictEqual(expectedCaptures.get(key), sample) && diagnostic && expectedCaptures.delete(key),
      `unexpected C++ direct call source receipt: ${key}`);
    const { request, trace, modelSelections, model } = cli.stdout;
    const [opened, proposed, terminal] = modelSelections;
    const args = (flag: string) => cli.argv[cli.argv.indexOf(flag) + 1];
    const sourcePosition = sample.source.indexOf(sample.needle) + sample.delta;
    const previousLines = sample.source.slice(0, sourcePosition).split("\n");
    requireReceipt(modelSelections.length === 3 && opened && proposed && terminal
      && opened.stage === "observe" && proposed.stage === "select" && terminal.stage === "terminal"
      && sourcePosition >= sample.delta && request.position.line === previousLines.length
      && request.position.column === Array.from(previousLines.at(-1)!).length + 1
      && cli.argv[1] === "calls" && args("--repo") === request.repo && args("--scope") === request.file
      && args("--anchor-file") === request.file && args("--language") === "cpp" && args("--max-depth") === "1"
      && Number(args("--anchor-line")) === request.position.line && Number(args("--anchor-column")) === request.position.column
      && args("--model-package") === diagnostic.model.packageRef && isDeepStrictEqual(model, diagnostic.model)
      && isDeepStrictEqual(thresholds, diagnostic.thresholds) && oracle.exit === 0 && oracle.stdout.kind === "TranslationUnitDecl"
      && oracle.argv.at(-1) === "-" && oracle.argv.includes("-ast-dump=json")
      && trace.reads.length === 2 && trace.reads.every(read => read.complete) && opened.selected === "observe"
      && "observed" in trace && trace.compiler?.exit === 0 && trace.observed,
    `C++ direct call capture lacks its actual request, source, compiler or phases: ${key}`);
    const source = Buffer.from(sample.source);
    const truth = independentPosition(oracle.stdout, source, Buffer.byteLength(sample.source.slice(0, sourcePosition)));
    const projection = trace.observed;
    requireReceipt(isDeepStrictEqual(projection.candidates.map(candidate => candidate.nameSpan.startByte),
      truth.definitions.map(node => node.loc!.offset))
      && (projection.callee?.name ?? null) === (truth.name ?? null)
      && (!truth.match || projection.callee?.sameNameDefinitions === truth.named.length
        && projection.callee?.sameNamePrototypes === truth.prototypes && projection.callee?.locallyShadowed === truth.shadow
        && isDeepStrictEqual(projection.callee?.token, truth.match.token)),
    `C++ direct call learner projection differs from actual source facts: ${key}`);
    const verified = truth.proposal !== "DEFER" && proposed.selected === truth.proposal;
    const gold = { observe: "observe", select: truth.proposal, terminal: verified ? "RETURN" : "DEFER" };
    const attested = projection.proposal?.reason === null;
    requireReceipt(isDeepStrictEqual(capture.gold, gold) && attested === verified
      && opened.receipt === null && proposed.receipt === trace.reads[0]!.receipt
      && proposed.previousStepRef === opened.stepRef && terminal.previousStepRef === proposed.stepRef,
    `C++ direct call labels or causal receipts differ from independent truth: ${key}`);
    for (const step of modelSelections) {
      const options = step.stage === "observe" ? ["observe", "DEFER"] : step.stage === "terminal" ? ["RETURN", "DEFER"]
        : [...projection.candidates.map(candidate => candidate.ref), "DEFER"];
      const vectors = encodeCppDirectCallGroup(step.context, thresholds, step.stage === "observe" ? null : projection);
      const decision = scoreTsJsSymbolGroup(vectors, diagnostic.tensors);
      requireReceipt(isDeepStrictEqual(step.context.candidateGroup.candidates.map(candidate => candidate.candidateRef), options)
        && isDeepStrictEqual(step.vectors, vectors) && isDeepStrictEqual(step.rawScores, decision.scores)
        && (decision.selected?.candidateRef ?? null) === step.selected && step.reason === decision.reason
        && (step.stage !== "terminal" || vectors.every(row => row.vector[22] === Number(verified))),
      `C++ direct call vector or model trajectory mismatch: ${step.stepRef}`);
      if (arm === "wrong-target" && step.stage !== "terminal") continue;
      const studentGroup = remaining.get(step.stepRef);
      const label = studentGroup && labels.get(studentGroup.group_id);
      const encoded = step.context.candidateGroup.candidates.map(({ candidateRef, candidateKind, optionSemantics }, index) => ({
        candidateRef, candidateKind, optionSemantics, input: vectors[index]!.vector, missingMode: vectors[index]!.missingMode,
      }));
      requireReceipt(studentGroup && label && remaining.delete(step.stepRef) && studentGroup.language === "cpp"
        && studentGroup.partition === "TRAIN" && studentGroup.sourceGroup === sample.family && studentGroup.sampleId === sample.case
        && studentGroup.requestRef === step.context.requestRef && studentGroup.candidateGroupRef === step.context.candidateGroup.candidateGroupRef
        && isDeepStrictEqual(studentGroup.candidates, encoded) && isDeepStrictEqual(label.goldAllowedCandidateRefs, [gold[step.stage]])
        && !label.labelMissing && label.trainingEligible !== false,
      `C++ direct call TRAIN group differs from its retained candidates or independent supervision: ${step.stepRef}`);
    }
  }
  requireReceipt(expectedCaptures.keys().next().done && remaining.keys().next().done,
    "C++ direct call requires the complete fixed capture set");
}
