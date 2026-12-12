import { readFile } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { runCppNamedCallReferences } from "../adapters/cli/cpp-named-call-references.js";
import { loadCppQueryPackage } from "../adapters/cli/cpp-query-package.js";
import { cppSourceSpan, type CppAstNode } from "../adapters/cli/cpp-retained-observation.js";
import { scoreTsJsSymbolGroup } from "../adapters/cli/tsjs-symbol-candidate-evidence.js";
import type { UnifiedRunnerCorpusConfig } from "./l2-standard-runner.js";
import { CPP_NAMED_CALL_REFS_DIAGNOSTIC_VERSION, CPP_NAMED_CALL_REFS_ENCODER_VERSION, CPP_NAMED_CALL_REFS_MODEL_ID } from "./unified-model-package.js";
import type { StudentGroup } from "./unified-student-converter.js";
import type { SupervisionRow } from "./unified-supervision-converter.js";
import { UnifiedTrainDataError } from "./unified-train-config.js";
import { loadFeatureThresholdsFromFile } from "./unified-thresholds.js";

type Example = { case: string; family: string; source: string; name: string; disposition: string; arms: string[] };
type Report = Extract<Awaited<ReturnType<typeof runCppNamedCallReferences>>, { trace: { declarationReceipt: unknown } }>;
type Capture = { sample: Example; arm: string; gold: Record<string, string[]>; cli: { argv: string[]; exit: number; stdout: Report };
  oracle: { argv: string[]; exit: number; stdout: CppAstNode; root: string; directSites: number[][] } };

function requireReceipt(value: unknown, message: string): asserts value {
  if (!value) throw new UnifiedTrainDataError(message);
}

function countDirectSites(root: CppAstNode, identity: string, bytes: Buffer) {
  const result = new Set<string>();
  function visit(node: CppAstNode) {
    if (node.kind === "CallExpr") {
      let leaf = node.inner?.[0];
      while (leaf?.kind === "ImplicitCastExpr" && leaf.inner?.length === 1) leaf = leaf.inner[0];
      if (leaf?.kind === "DeclRefExpr" && leaf.referencedDecl?.id === identity) {
        const token = cppSourceSpan(bytes, leaf.range?.begin, leaf.range?.end);
        if (token) result.add(`${token.startByte}:${token.endByte}`);
      }
    }
    for (const child of node.inner ?? []) visit(child);
  }
  visit(root);
  return result;
}

export async function requireCppNamedReferenceFitReceipts(corpus: UnifiedRunnerCorpusConfig, student: readonly StudentGroup[],
  labels: ReadonlyMap<string, SupervisionRow>, thresholdsPath: string, parentGroups: ReadonlySet<string>) {
  const { cppNamedReferenceSourcePlanPath, cppNamedReferenceObservationRowsPath, cppNamedReferenceDiagnosticPackagePaths } = corpus;
  requireReceipt(cppNamedReferenceSourcePlanPath && cppNamedReferenceObservationRowsPath && cppNamedReferenceDiagnosticPackagePaths?.length === 3,
    "C++ named references require their fixed source plan, CLI captures and diagnostics");
  const [rawPlan, rawCaptures, thresholds] = await Promise.all([
    readFile(resolve(cppNamedReferenceSourcePlanPath), "utf8"),
    readFile(resolve(cppNamedReferenceObservationRowsPath), "utf8"),
    loadFeatureThresholdsFromFile(resolve(thresholdsPath), CPP_NAMED_CALL_REFS_ENCODER_VERSION),
  ]);
  const plan = JSON.parse(rawPlan) as Example[];
  const captures = new Map<string, Example>(plan.flatMap(sample => sample.arms.map(arm => [`${sample.case}:${arm}`, sample] as const)));
  const packages = new Map(await Promise.all(cppNamedReferenceDiagnosticPackagePaths.map(async path => [
    basename(path, ".json"),
    await loadCppQueryPackage(path, CPP_NAMED_CALL_REFS_MODEL_ID, CPP_NAMED_CALL_REFS_ENCODER_VERSION, CPP_NAMED_CALL_REFS_DIAGNOSTIC_VERSION, []),
  ] as const)));
  const remaining = new Map(student.filter(group => !parentGroups.has(group.group_id)).map(group => [group.stepId, group]));
  requireReceipt(plan.length === 11 && new Set(plan.map(sample => sample.family)).size === 11 && captures.size === 13
    && remaining.size === 66 && [...remaining.values()].reduce((sum, group) => sum + group.candidates.length, 0) === 181,
  "C++ named references require all 66 fixed new groups and 181 candidates");
  for (const line of rawCaptures.trim().split("\n")) {
    const captured = JSON.parse(line) as Capture | { stage: string };
    if ("stage" in captured) continue;
    const { sample, oracle, cli, arm } = captured;
    const key = `${sample.case}:${arm}`;
    const diagnostic = packages.get(arm);
    requireReceipt(diagnostic && isDeepStrictEqual(captures.get(key), sample) && captures.delete(key),
      `invalid C++ named reference evidence ${key}`);
    const { model, request, trace, modelSelections } = cli.stdout;
    const [opened, rootChoice] = modelSelections;
    const args = (flag: string) => cli.argv[cli.argv.indexOf(flag) + 1];
    const bytes = Buffer.from(sample.source);
    const globals = (oracle.stdout.inner ?? []).filter(node => node.kind === "FunctionDecl" && node.loc?.offset !== undefined);
    const body = (node: CppAstNode) => node.inner?.find(child => child.kind === "CompoundStmt");
    const declarations = globals.filter(node => node.name === sample.name);
    const namedDefinitions = declarations.filter(body);
    const root = declarations.length === 1 ? namedDefinitions[0] : undefined;
    const expectedRoot = root ? `decl@${root.loc!.offset}` : "DEFER";
    const bodies = globals.filter(body);
    const definitions = new Map(bodies.map(node => [`decl@${node.loc!.offset}`, node]));
    const phaseOrder = [...definitions.keys()];
    const trueSites = new Set(bodies.flatMap(node => root?.id ? [...countDirectSites(body(node)!, root.id, bytes)] : []));
    const knownRoot = rootChoice?.selected === expectedRoot && root !== undefined;
    requireReceipt(cli.argv[1] === "symbols" && cli.argv.includes("--include-references") && args("--result-mode") === "all"
      && args("--repo") === request.repo && args("--scope") === request.file && args("--symbol") === request.name
      && request.name === sample.name && args("--language") === "cpp" && args("--model-package") === diagnostic.model.packageRef
      && isDeepStrictEqual(diagnostic.model, model) && isDeepStrictEqual(thresholds, diagnostic.thresholds)
      && oracle.exit === 0 && oracle.argv.includes("-ast-dump=json") && expectedRoot === oracle.root
      && isDeepStrictEqual([...trueSites].sort(), oracle.directSites.map(span => span.join(":")).sort())
      && opened?.stage === "observe" && opened.selected === "observe" && rootChoice?.stage === "declaration"
      && trace.compiler?.exit === 0 && trace.reads.length === 2 && trace.reads.every(read =>
        read.complete && "bytesRead" in read && read.bytesRead === bytes.length)
      && rootChoice.receipt === trace.reads[0]?.receipt && Boolean(trace.declarationReceipt) === knownRoot,
    `C++ named reference source and root observation disagree: ${key}`);

    const pending = new Set(phaseOrder);
    const retainedLabels = new Set(Object.keys(captured.gold));
    const verifiedSites = new Set<string>();
    let nextScan = 0;
    let nextAttempt = 0;
    let scan: Report["trace"]["scans"][number] | undefined;
    for (const [index, step] of modelSelections.entries()) {
      const score = scoreTsJsSymbolGroup(step.vectors, diagnostic.tensors);
      requireReceipt(step.previousStepRef === (modelSelections[index - 1]?.stepRef ?? null) && isDeepStrictEqual(score.scores, step.rawScores)
        && (score.selected?.candidateRef ?? null) === step.selected, `C++ named-reference diagnostic trace differs: ${key}/${step.stage}`);
      let allowed: string[];
      if (step.stage === "observe") {
        allowed = ["observe"];
      } else if (step.stage === "declaration") {
        requireReceipt(isDeepStrictEqual(step.vectors.map(candidate => candidate.candidateRef), [...phaseOrder, "DEFER"])
          && step.vectors.every(candidate => candidate.vector[46] === Math.min(2,namedDefinitions.length)
            && candidate.vector[47] === Math.min(2,declarations.length-namedDefinitions.length)),
        `C++ named-reference root lacks independent physical counts: ${key}`);
        allowed = [expectedRoot];
      } else if (step.stage === "scan") {
        allowed = [...pending];
        requireReceipt(isDeepStrictEqual(step.vectors.map(candidate => candidate.candidateRef), [...allowed, "DEFER"])
          && step.vectors.every(candidate => candidate.vector[51] === (candidate.candidateRef === "DEFER" ? -1
            : definitions.get(candidate.candidateRef)?.range?.begin?.offset! / bytes.length)),
        `C++ named-reference scan candidates differ from physical pending scopes: ${key}`);
        if (step.selected && step.selected !== "DEFER") {
          scan = trace.scans[nextScan++];
          requireReceipt(scan?.definition.ref === step.selected && scan.receipt === `${step.stepRef}:scan` && pending.delete(step.selected),
            `C++ named-reference scan did not publish its actual action receipt: ${key}`);
        }
      } else if (step.stage === "relation") {
        const attempt = trace.attempts[nextAttempt++];
        requireReceipt(attempt && scan && attempt.scanReceipt === scan.receipt && scan.sites.some(site => isDeepStrictEqual(site.token, attempt.callSite)),
          `C++ named-reference relation did not use its actual scan: ${key}`);
        const physical = `${attempt.callSite.startByte}:${attempt.callSite.endByte}`;
        allowed = [trueSites.has(physical) ? expectedRoot : "DEFER"];
        if (attempt.reason === null) {
          requireReceipt(trueSites.has(physical) && !verifiedSites.has(physical) && attempt.proposed?.ref === expectedRoot
            && attempt.receipt === `${step.stepRef}:attestation`, `C++ named-reference proposition lacks independent source proof: ${key}`);
          verifiedSites.add(physical);
        }
      } else {
        const closed = knownRoot && pending.size === 0 && trace.unscoredSites === 0 && trace.declarators.length === 0
          && trace.scans.every(item => item.barriers.length === 0) && trace.attempts.every(item => item.reason === null)
          && isDeepStrictEqual([...verifiedSites].sort(), [...trueSites].sort());
        requireReceipt(step.context.evaluation.conditionStates[0]?.state === (closed ? "satisfied" : "unsatisfied")
          && cli.exit === (closed && step.selected === "RETURN" ? 0 : 2), `C++ named-reference terminal differs from actual scope coverage: ${key}`);
        allowed = [closed ? "RETURN" : "DEFER"];
      }
      if (arm === "no-scan" && step.stage !== "terminal") continue;
      const group = remaining.get(step.stepRef);
      const label = group && labels.get(group.group_id);
      const encoded = step.context.candidateGroup.candidates.map(({ candidateRef, candidateKind, optionSemantics }, position) => ({
        candidateRef, candidateKind, optionSemantics, input: step.vectors[position]!.vector, missingMode: step.vectors[position]!.missingMode,
      }));
      requireReceipt(group && label && remaining.delete(step.stepRef) && retainedLabels.delete(step.stepRef)
        && group.sourceGroup === sample.family && group.sampleId === sample.case && group.language === "cpp"
        && group.requestRef === step.context.requestRef && group.candidateGroupRef === step.context.candidateGroup.candidateGroupRef
        && isDeepStrictEqual(group.candidates, encoded) && isDeepStrictEqual(captured.gold[step.stepRef], allowed)
        && !label.labelMissing && label.trainingEligible !== false && isDeepStrictEqual(label.goldAllowedCandidateRefs, allowed),
      `C++ named-reference vectors or supervision violate actual independent evidence: ${key}/${step.stage}`);
    }
    requireReceipt(retainedLabels.size === 0 && nextScan === trace.scans.length && nextAttempt === trace.attempts.length,
      `C++ named-reference input omitted evidence: ${key}`);
  }
  requireReceipt(captures.keys().next().done && remaining.keys().next().done, "C++ named references require their full formal TRAIN episodes");
}
