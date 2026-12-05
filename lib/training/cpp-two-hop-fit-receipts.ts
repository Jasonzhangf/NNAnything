import { readFile } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { encodeCppTwoHopCallGroup, type runCppTwoHopCall } from "../adapters/cli/cpp-two-hop-call-model.js";
import { loadCppQueryPackage } from "../adapters/cli/cpp-query-package.js";
import { cppAnchorByte, cppSourceSpan, type CppAstNode, type CppSourceSpan } from "../adapters/cli/cpp-retained-observation.js";
import { scoreTsJsSymbolGroup } from "../adapters/cli/tsjs-symbol-candidate-evidence.js";
import type { UnifiedRunnerCorpusConfig } from "./l2-standard-runner.js";
import { CPP_TWO_HOP_DIAGNOSTIC_VERSION, CPP_TWO_HOP_ENCODER_VERSION, CPP_TWO_HOP_MODEL_ID } from "./unified-model-package.js";
import type { StudentGroup } from "./unified-student-converter.js";
import type { SupervisionRow } from "./unified-supervision-converter.js";
import { UnifiedTrainDataError } from "./unified-train-config.js";
import { loadFeatureThresholdsFromFile } from "./unified-thresholds.js";

type Example = { case: string; family: string; source: string; anchor: string;
  scope: "zero" | "one" | "many" | "opaque" | "indirect"; arm: string[] };
type Report = Extract<Awaited<ReturnType<typeof runCppTwoHopCall>>, { trace: { attempts: unknown } }>;
type Capture = { sample: Example; arm: string; gold: Record<string, string>;
  oracle: { exit: number; stdout: CppAstNode; llvm: { exit: number; stdout: string } | null };
  cli: { argv: string[]; exit: number; stdout: Report } };

function requireReceipt(observed: unknown, message: string): asserts observed {
  if (!observed) throw new UnifiedTrainDataError(message);
}

function observedCalls(node: CppAstNode, bytes: Buffer) {
  const result: { span: CppSourceSpan; binding: CppAstNode["referencedDecl"] }[] = [];
  function visit(current: CppAstNode) {
    if (current.kind === "CallExpr") {
      let leaf = current.inner?.[0];
      while (leaf?.kind === "ImplicitCastExpr" && leaf.inner?.length === 1) leaf = leaf.inner[0];
      if (leaf?.kind === "DeclRefExpr") {
        const span = cppSourceSpan(bytes, leaf.range?.begin, leaf.range?.end);
        if (span) result.push({ span, binding: leaf.referencedDecl });
      }
    }
    for (const child of current.inner ?? []) visit(child);
  }
  visit(node);
  return result;
}

export async function requireCppTwoHopFitReceipts(corpus: UnifiedRunnerCorpusConfig, student: readonly StudentGroup[],
  labels: ReadonlyMap<string, SupervisionRow>, thresholdsPath: string, parentGroups: ReadonlySet<string>) {
  const { cppTwoHopSourcePlanPath, cppTwoHopObservationRowsPath, cppTwoHopDiagnosticPackagePaths } = corpus;
  requireReceipt(cppTwoHopSourcePlanPath && cppTwoHopObservationRowsPath && cppTwoHopDiagnosticPackagePaths?.length === 3,
    "C++ two-hop fitting requires the real source plan, captures and diagnostic arms");
  const [rawPlan, rawCaptures, thresholds] = await Promise.all([
    readFile(resolve(cppTwoHopSourcePlanPath), "utf8"),
    readFile(resolve(cppTwoHopObservationRowsPath), "utf8"),
    loadFeatureThresholdsFromFile(resolve(thresholdsPath), CPP_TWO_HOP_ENCODER_VERSION),
  ]);
  const plan = JSON.parse(rawPlan) as Example[];
  const captures = new Map<string, Example>(plan.flatMap(sample => sample.arm.map(arm => [`${sample.case}:${arm}`, sample] as const)));
  const packages = new Map(await Promise.all(cppTwoHopDiagnosticPackagePaths.map(async path => [
    basename(path, ".json"),
    await loadCppQueryPackage(path, CPP_TWO_HOP_MODEL_ID, CPP_TWO_HOP_ENCODER_VERSION, CPP_TWO_HOP_DIAGNOSTIC_VERSION, []),
  ] as const)));
  const newGroups = new Map(student.filter(group => !parentGroups.has(group.group_id)).map(group => [group.stepId, group]));
  requireReceipt(plan.length === 9 && new Set(plan.map(sample => sample.family)).size === 9 && captures.size === 11
    && newGroups.size === 43 && [...newGroups.values()].reduce((count, group) => count + group.candidates.length, 0) === 114,
  "C++ two-hop fitting requires all 43 new groups and 114 candidates");
  for (const line of rawCaptures.trim().split("\n")) {
    const capture = JSON.parse(line) as Capture | { stage: string };
    if ("stage" in capture) continue;
    const { sample, arm, oracle, cli } = capture;
    const key = `${sample.case}:${arm}`;
    const diagnostic = packages.get(arm);
    requireReceipt(diagnostic && isDeepStrictEqual(captures.get(key), sample) && captures.delete(key), `invalid C++ two-hop capture ${key}`);
    const { request, trace, model, modelSelections } = cli.stdout;
    const [opened, root] = modelSelections;
    const stop = modelSelections.at(-1);
    const scanChoice = modelSelections.find(step => step.stage === "scan");
    const next = modelSelections.find(step => step.stage === "select" && step.depth === 2);
    const [first, second] = trace.attempts;
    const actualScan = trace.scan;
    const args = (flag: string) => cli.argv[cli.argv.indexOf(flag) + 1];
    const bytes = Buffer.from(sample.source);
    const offset = cppAnchorByte(bytes, request.position);
    const anchor = sample.source.indexOf(sample.anchor);
    const functions = (oracle.stdout.inner ?? []).filter(node => node.kind === "FunctionDecl");
    const definitions = new Map(functions.filter(node => node.inner?.some(child => child.kind === "CompoundStmt")).map(node => [node.id, node]));
    const calls = [...definitions.values()].flatMap(node => observedCalls(node, bytes));
    const firstCalls = calls.filter(call => offset !== null && call.span.startByte <= offset && offset < call.span.endByte);
    const firstDefinition = definitions.get(firstCalls[0]?.binding?.id);
    const firstCallee = first?.observation.callee;
    requireReceipt(cli.argv[1] === "calls" && args("--repo") === request.repo && args("--anchor-file") === request.file
      && args("--scope") === request.file && args("--language") === "cpp" && args("--max-depth") === "2"
      && Number(args("--anchor-line")) === request.position.line && Number(args("--anchor-column")) === request.position.column
      && request.maxDepth === 2 && args("--model-package") === diagnostic.model.packageRef
      && isDeepStrictEqual(diagnostic.model, model) && isDeepStrictEqual(diagnostic.thresholds, thresholds)
      && oracle.exit === 0 && oracle.stdout.kind === "TranslationUnitDecl" && trace.compiler?.exit === 0
      && trace.reads.length === 2 && trace.reads.every(read => read.complete && "bytesRead" in read && read.bytesRead === bytes.length)
      && opened?.stage === "observe" && opened.selected === "observe" && root?.stage === "select" && root.depth === 1
      && root.receipt === trace.reads[0]?.receipt && stop?.stage === "terminal"
      && anchor >= 0 && offset === Buffer.byteLength(sample.source.slice(0, anchor)) && firstCalls.length === 1
      && firstDefinition && firstCalls[0]?.binding?.kind === "FunctionDecl" && firstDefinition.loc?.offset !== undefined
      && first?.attestation?.reason === null && first.reason === null && firstCallee
      && isDeepStrictEqual(firstCallee.token, firstCalls[0]!.span)
      && first.attestation.target.nameSpan.startByte === firstDefinition.loc.offset
      && root.selected === first.attestation.target.ref && scanChoice?.receipt === first.attestation.receipt,
    `C++ two-hop source and first attestation disagree: ${key}`);
    const firstGold = `decl@${firstDefinition.loc.offset}`;
    const sites = observedCalls(firstDefinition, bytes);
    const secondDefinition = sites.length === 1 && sites[0]?.binding?.kind === "FunctionDecl" ? definitions.get(sites[0].binding.id) : null;
    const secondGold = secondDefinition?.loc?.offset === undefined ? "DEFER" : `decl@${secondDefinition.loc.offset}`;
    const scanned = scanChoice.selected === "SCAN_BODY";
    requireReceipt(scanned === (actualScan !== null) && (!scanned || actualScan?.firstAttestation === first.attestation.receipt
      && actualScan.sourceReceipt === trace.reads[0]?.receipt && actualScan.receipt === `${scanChoice.stepRef}:scan`
      && isDeepStrictEqual(actualScan.sites.map(site => site.token), sites.map(site => site.span))),
    `C++ two-hop scan receipt differs from independent occurrence census: ${key}`);
    if (sample.scope === "opaque") {
      const name = firstDefinition.name!;
      const body = oracle.llvm?.stdout.split("\n").findIndex(line => line.startsWith("define") && line.includes(`@_Z${name.length}${name}v(`)) ?? -1;
      const ir = oracle.llvm?.stdout.split("\n").slice(body + 1) ?? [];
      const end = ir.findIndex(line => line === "}");
      requireReceipt(oracle.llvm?.exit === 0 && body >= 0 && end >= 0
        && ir.slice(0, end).some(line => /\bcall\b[^\n]*@_Z8measuredv\b/u.test(line))
        && actualScan?.barriers.some(barrier => barrier.kind === "opaque_declarator"
          && barrier.location && bytes.toString("utf8", barrier.location.startByte, barrier.location.endByte).includes("measured()")),
      `C++ two-hop opaque source lacks its barrier and independent IR evidence: ${key}`);
    }
    const secondAllowed = scanned && actualScan?.barriers.length === 0 && sites.length === 1;
    requireReceipt(Boolean(next) === secondAllowed && Boolean(second) === secondAllowed, `C++ two-hop second attempt preconditions disagree: ${key}`);
    const attestedSecond = second?.attestation?.reason === null && second.reason === null;
    if (secondAllowed) {
      requireReceipt(next?.receipt === actualScan!.receipt && isDeepStrictEqual(second?.observation.callee?.token, sites[0]?.span)
        && (!attestedSecond || secondGold !== "DEFER" && next?.selected === secondGold && second?.attestation?.target.ref === secondGold),
      `C++ two-hop second attempt lacks its actual scan or independent binding: ${key}`);
    }
    const covered = scanned && actualScan?.barriers.length === 0 && (sites.length === 0 || attestedSecond);
    requireReceipt(stop.context.evaluation.conditionStates[0]?.state === (covered ? "satisfied" : "unsatisfied")
      && cli.exit === (covered && stop.selected === "RETURN" ? 0 : 2), `C++ two-hop terminal ignores actual post-verification state: ${key}`);

    const remainingGold = new Set(Object.keys(capture.gold));
    for (const [index, step] of modelSelections.entries()) {
      const previous = modelSelections[index - 1];
      let receipt: string | null = null;
      let outcome = "none";
      if (previous?.stage === "observe") {
        receipt = trace.reads[0]?.receipt ?? null;
        outcome = receipt ? "success" : "none";
      } else if (previous?.stage === "scan" && actualScan) {
        receipt = actualScan.receipt;
        outcome = actualScan.barriers.length ? "partial" : "success";
      } else if (previous?.stage === "select") {
        const attestation = trace.attempts[previous.depth - 1]?.attestation;
        if (attestation) {
          receipt = attestation.receipt;
          outcome = attestation.reason === null ? "success" : "failed";
        }
      }
      requireReceipt(step.receipt === receipt && isDeepStrictEqual(step.context.action, {
        previousActionRef: previous ? `cpp.two-hop.${previous.stage}` : null, receiptRef: receipt, outcome,
      }), `C++ two-hop input receipt does not match the dispatched action: ${key}/${step.stage}`);
      const attempt = step.stage === "select" ? trace.attempts[step.depth - 1] : undefined;
      const knownScan = step.stage === "terminal" || step.stage === "select" && step.depth === 2 ? actualScan : null;
      const vectors = encodeCppTwoHopCallGroup(step.context, thresholds, attempt?.observation ?? null, step.stage, step.depth, knownScan);
      const decision = scoreTsJsSymbolGroup(vectors, diagnostic.tensors);
      requireReceipt(step.previousStepRef === (previous?.stepRef ?? null) && isDeepStrictEqual(step.vectors, vectors)
        && isDeepStrictEqual(step.rawScores, decision.scores) && step.selected === (decision.selected?.candidateRef ?? null),
      `C++ two-hop probe no longer matches its real model projection: ${key}/${step.stage}`);
      if (arm !== "continue" && step.stage !== "terminal") continue;
      const expected = step.stage === "observe" ? "observe" : step.stage === "scan" ? "SCAN_BODY" : step.stage === "select"
        ? step.depth === 1 ? firstGold : secondGold : covered ? "RETURN" : "DEFER";
      const group = newGroups.get(step.stepRef);
      const label = group && labels.get(group.group_id);
      const encoded = step.context.candidateGroup.candidates.map(({ candidateRef, candidateKind, optionSemantics }, position) => ({
        candidateRef, candidateKind, optionSemantics, input: vectors[position]!.vector, missingMode: vectors[position]!.missingMode,
      }));
      requireReceipt(group && label && newGroups.delete(step.stepRef) && remainingGold.delete(step.stepRef)
        && group.sourceGroup === sample.family && group.sampleId === sample.case && group.requestRef === step.context.requestRef
        && group.candidateGroupRef === step.context.candidateGroup.candidateGroupRef && group.language === "cpp"
        && isDeepStrictEqual(group.candidates, encoded) && capture.gold[step.stepRef] === expected
        && !label.labelMissing && label.trainingEligible !== false && isDeepStrictEqual(label.goldAllowedCandidateRefs, [expected]),
      `C++ two-hop labels or candidate vectors disagree with real receipts: ${key}/${step.stage}`);
    }
    requireReceipt(remainingGold.size === 0, `C++ two-hop capture carries an unused gold: ${key}`);
  }
  requireReceipt(captures.keys().next().done && newGroups.keys().next().done, "C++ two-hop fitting requires all captured requests and all new groups");
}
