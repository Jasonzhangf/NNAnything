import { readFile } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { encodeCppDeclarationGroup, loadCppDeclarationPackage, type runCppDeclaration } from "../adapters/cli/cpp-declaration-model.js";
import { scoreTsJsSymbolGroup } from "../adapters/cli/tsjs-symbol-candidate-evidence.js";
import type { UnifiedRunnerCorpusConfig } from "./l2-standard-runner.js";
import type { StudentGroup } from "./unified-student-converter.js";
import type { SupervisionRow } from "./unified-supervision-converter.js";
import { UnifiedTrainDataError } from "./unified-train-config.js";
import { CPP_DECLARATION_ENCODER_VERSION } from "./unified-model-package.js";
import { loadFeatureThresholdsFromFile } from "./unified-thresholds.js";

type Report = Awaited<ReturnType<typeof runCppDeclaration>>;
type Step = Report["modelSelections"][number];
type Example = { case: string; family: string; name: string; source: string; closed: boolean; witnesses: string[]; packages?: string[] };
type Ast = { kind?: string; name?: string; isImplicit?: boolean; explicitlyDeleted?: boolean; explicitlyDefaulted?: string;
  loc?: { offset?: number; tokLen?: number }; inner?: Ast[] };
type Capture = { example: Example; package: string; oracle: { argv: string[]; exit: number; stdout: Ast };
  cli: { argv: string[]; exit: number; stdout: Report } };

function requireReceipt(condition: unknown, message: string): asserts condition {
  if (!condition) throw new UnifiedTrainDataError(message);
}

function independentDeclarations(root: Ast) {
  const byByte = new Map<number, { declaration: Ast; owner: string[] }>();
  function collect(children: readonly Ast[], owner: string[]) {
    for (const declaration of children) {
      if (declaration.kind === "NamespaceDecl" && typeof declaration.name === "string") {
        collect(declaration.inner ?? [], [...owner, declaration.name]);
      } else if (declaration.kind === "FunctionDecl" && !declaration.isImplicit && declaration.loc?.offset !== undefined) {
        const offset = declaration.loc.offset;
        requireReceipt(Number.isSafeInteger(offset) && !byByte.has(offset), "C++ independent compiler witness has an ambiguous declaration location");
        byByte.set(offset, { declaration, owner });
      }
    }
  }
  collect(root.inner ?? [], []);
  return byByte;
}

function independentGold(step: Step, source: Buffer, name: string, observed: ReturnType<typeof independentDeclarations>) {
  const candidate = step.candidate;
  requireReceipt(candidate, "C++ declaration judge requires a captured candidate");
  const { startByte, endByte } = candidate.nameSpan;
  const match = observed.get(startByte);
  const { declaration, owner } = match ?? {};
  requireReceipt(declaration && declaration.loc?.tokLen === endByte - startByte
    && declaration.name === candidate.name && isDeepStrictEqual(owner, candidate.owner)
    && source.subarray(startByte, endByte).equals(Buffer.from(candidate.name)),
  "C++ declaration candidate does not match the independent compiler token and owner");
  if (owner!.length !== 0 || declaration.name !== name) return "judge=false";
  if (declaration.inner?.some(child => child.kind === "CompoundStmt")) return "judge=true";
  return declaration.explicitlyDeleted || declaration.explicitlyDefaulted ? "judge=unknown" : "judge=false";
}

export async function requireCppDeclarationFitReceipts(corpus: UnifiedRunnerCorpusConfig, student: readonly StudentGroup[],
  labels: ReadonlyMap<string, SupervisionRow>, thresholdsPath: string) {
  const { cppDeclarationObservationRowsPath, cppDeclarationSourcePlanPath, cppDeclarationDiagnosticPackagePaths } = corpus;
  requireReceipt(cppDeclarationObservationRowsPath && cppDeclarationSourcePlanPath && cppDeclarationDiagnosticPackagePaths?.length === 2,
    "C++ declaration training requires fixed source plan, actual observations, and both engineering packages");
  const [rawCaptures, rawPlan, thresholds, ...packages] = await Promise.all([
    readFile(resolve(cppDeclarationObservationRowsPath), "utf8"), readFile(resolve(cppDeclarationSourcePlanPath), "utf8"),
    loadFeatureThresholdsFromFile(resolve(thresholdsPath), CPP_DECLARATION_ENCODER_VERSION),
    ...cppDeclarationDiagnosticPackagePaths.map(path => loadCppDeclarationPackage(resolve(path))),
  ]);
  const captures = rawCaptures.trim().split(/\r?\n/u).map(line => JSON.parse(line) as Capture);
  const plan = JSON.parse(rawPlan) as Example[];
  const requested = new Map<string, Example>(plan.flatMap(row => (row.packages ?? ["continue"]).map(name => [`${row.case}/${name}`, row] as const)));
  const byPackage = new Map(packages.map(pack => [basename(pack.model.packageRef, ".json"), pack]));
  const byStep = new Map(student.map(group => [group.stepId, group]));
  requireReceipt(plan.length > 0 && requested.size === captures.length && byStep.size === student.length
    && byPackage.size === 2 && byPackage.has("continue") && byPackage.has("unknown-judge"),
  "C++ declaration requires distinct approved sources and diagnostic observations");
  const remaining = new Set(byStep.keys());
  const labelKinds = new Set<string>();

  for (const { example, package: name, oracle, cli } of captures) {
    const key = `${example.case}/${name}`;
    const expected = requested.get(key);
    requested.delete(key);
    const report = cli.stdout;
    const { request, model, trace, modelSelections } = report;
    const pkg = byPackage.get(name);
    const argv = ["symbols", "--language", "cpp", "--repo", request.repo, "--scope", request.file, "--symbol", request.name,
      "--result-mode", "all", "--model-package", model.packageRef, "--no-log"];
    const source = Buffer.from(example.source);
    requireReceipt(expected && isDeepStrictEqual(expected, example) && pkg?.model.diagnostic && isDeepStrictEqual(pkg.model, model)
      && isDeepStrictEqual(pkg.thresholds, thresholds) && basename(cli.argv[0] ?? "") === "nn-code" && isDeepStrictEqual(cli.argv.slice(1), argv)
      && request.name === example.name && request.file === "source.cpp" && oracle.exit === 0 && oracle.argv.includes("-ast-dump=json")
      && oracle.argv.at(-1) === request.file && oracle.stdout.kind === "TranslationUnitDecl"
      && "coverageClosed" in trace && trace.coverageClosed === example.closed && trace.compiler?.exit === 0
      && trace.reads.length === 2 && trace.reads.every(read => read.complete && read.file === request.file && read.bytesRead === source.length)
      && cli.exit === (report.status === "achieved" ? 0 : 2) && modelSelections[0]?.stage === "observe"
      && modelSelections[0].selected === "observe" && modelSelections.at(-1)?.stage === "terminal",
    `C++ declaration capture differs from fixed source, compiler or public request: ${key}`);
    const observations = independentDeclarations(oracle.stdout);
    const witnesses = [...observations.values()].filter(({ declaration, owner }) => owner.length === 0
      && declaration.name === example.name && declaration.inner?.some(child => child.kind === "CompoundStmt"));
    requireReceipt(!example.closed || isDeepStrictEqual(witnesses.map(({ declaration }) => declaration.name), example.witnesses),
      `C++ declaration independent witness differs from the predeclared source: ${key}`);
    const decisions = modelSelections.slice(1, -1);
    requireReceipt(decisions.every(step => step.stage === "judge"), `C++ declaration stage chain is incomplete: ${key}`);
    const determinate = decisions.every(step => step.selected === "judge=true" || step.selected === "judge=false");
    const receipt = trace.reads[0]!.receipt;
    for (const step of modelSelections) {
      const { context, stage } = step;
      const allowed = stage === "observe" ? ["observe", "DEFER"] : stage === "terminal" ? ["RETURN", "DEFER"]
        : ["judge=true", "judge=false", "judge=unknown"];
      const coverage = stage === "observe" ? null : example.closed;
      const vectors = encodeCppDeclarationGroup(context, thresholds, step.candidate, coverage);
      const scored = scoreTsJsSymbolGroup(vectors, pkg.tensors);
      requireReceipt(context.route.domain === "cpp" && context.route.decisionKind === "R"
        && context.goal.requestedDeclaration?.name === request.name && context.action.receiptRef === (stage === "observe" ? null : receipt)
        && isDeepStrictEqual(context.candidateGroup.candidates.map(candidate => candidate.optionSemantics), allowed)
        && isDeepStrictEqual(step.vectors, vectors) && isDeepStrictEqual(step.rawScores, scored.scores)
        && step.selected === (scored.selected?.candidateRef ?? null) && step.reason === scored.reason
        && (stage !== "terminal" || vectors.every(row => row.vector[22] === Number(determinate))),
      `C++ declaration phase differs from its retained input or real score: ${step.stepRef}`);
      const gold = stage === "observe" ? "observe" : stage === "judge" ? independentGold(step, source, example.name, observations)
        : determinate && example.closed ? "RETURN" : "DEFER";
      if (name === "unknown-judge" && stage !== "terminal") continue;
      const group = byStep.get(step.stepRef);
      const label = group && labels.get(group.group_id);
      const options = context.candidateGroup.candidates.map(({ candidateRef, candidateKind, optionSemantics }, index) => ({
        candidateRef, candidateKind, optionSemantics, input: vectors[index]!.vector, missingMode: vectors[index]!.missingMode,
      }));
      requireReceipt(group && label && remaining.delete(step.stepRef) && group.sourceGroup === example.family && group.sampleId === example.case
        && group.requestRef === context.requestRef && group.candidateGroupRef === context.candidateGroup.candidateGroupRef
        && group.partition === "TRAIN" && group.language === "cpp" && (group.evidenceRefs[0] ?? null) === (stage === "observe" ? null : receipt)
        && isDeepStrictEqual(group.candidates, options) && isDeepStrictEqual(label.goldAllowedCandidateRefs, [gold])
        && !label.labelMissing && label.trainingEligible !== false,
      `C++ declaration TRAIN rows differ from retained candidates or independent supervision: ${step.stepRef}`);
      labelKinds.add(gold);
    }
  }
  requireReceipt(requested.size === 0 && remaining.size === 0 && labelKinds.size === 6,
    "C++ declaration requires all original groups and all six observed gold actions");
}
