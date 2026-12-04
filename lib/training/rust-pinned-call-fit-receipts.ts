import { basename, resolve } from "node:path";
import { readFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { loadRustPinnedCallModel, type runRustPinnedCall } from "../adapters/cli/rust-pinned-call.js";
import { rustIdentifierName } from "../adapters/cli/rust-source-observation.js";
import type { projectRetainedRustCallBody } from "../adapters/cli/rust-call-observation.js";
import { sourceRanges, type RustByteSpan } from "../adapters/cli/rust-body-syntax.js";
import { scoreTsJsSymbolGroup } from "../adapters/cli/tsjs-symbol-candidate-evidence.js";
import type { RustSymbolRecord } from "../filters/rust-symbol-table-policy.js";
import type { UnifiedRunnerCorpusConfig } from "./l2-standard-runner.js";
import type { StudentGroup } from "./unified-student-converter.js";
import type { SupervisionRow } from "./unified-supervision-converter.js";
import { UnifiedTrainDataError } from "./unified-train-config.js";
import { RUST_CALL_RELATION_PAIRED_VERSION, RUST_MODULE_LAYOUT_BALANCED_VERSION,
  RUST_PINNED_CALL_STATE_ENCODER_VERSION } from "./unified-model-package.js";

type Report = Extract<Awaited<ReturnType<typeof runRustPinnedCall>>, { models: unknown }>;
type ModelStep = Report["modelSelections"][number];
type Call = ReturnType<typeof projectRetainedRustCallBody>["candidates"][number];
type Token = { spelling: string; span: Pick<RustByteSpan, "startByte" | "endByte"> };
type RootFacts = { use: { span: RustByteSpan; module: Token; target: Token; alias: Token | null };
  module: { spelling: string; name: string; span: RustByteSpan; nameSpan: RustByteSpan };
  body: { candidates: Call[] } };
type TargetFacts = { file: string; symbols: RustSymbolRecord[]; local: { ref: string }[] };
type Capture = { partition: "TRAIN"; sourceGroup: string; requestRef: string; sourceBytes: Record<string, string>; replayOf?: string;
  nnCode: { argv: string[]; exit: number; stdout: Report };
  oracle: { first: string | null; inner: string | null; compilerError: string | null;
    compiler: { argv: string[]; exit: number; stdout: string; stderr: string } } };

const stages = ["module_choice", "target_parse", "first_edge", "inner_inspect", "terminal"];
const actions = ["module", "parse", "inspect", "RETURN", "DEFER", "imported", "local", "judge_unknown"];
const missingValues = [[23, "G2", "scopeCoverage"], [24, "G3", "moduleLayout"], [27, "G3", "frontier"]] as const;

function requireReceipt(condition: unknown, message: string): asserts condition {
  if (!condition) throw new UnifiedTrainDataError(message);
}

function tokenAt(source: string, token: Token) {
  return Buffer.from(source).subarray(token.span.startByte, token.span.endByte).toString("utf8");
}

function rootTokensBelongToAst(result: Report, facts: RootFacts, source: string) {
  const items = result.trace.astObservations[0]?.sourceLayout?.topLevelItems;
  if (!items) return false;
  const module = items.filter(item => item.kind === "Mod");
  const imports = items.filter(item => item.kind === "Use");
  if (module.length !== 1 || imports.length !== 1 || module[0]!.hasAttributes !== false || imports[0]!.hasAttributes !== false) return false;
  const { point } = sourceRanges(Buffer.from(source));
  const sameSpan = (node: NonNullable<typeof items[number]["span"]> | null, span: RustByteSpan) => node
    && point(node.startLine, node.startCol) === span.startByte && point(node.endLine, node.endCol) === span.endByte;
  const within = (child: Token["span"], parent: Token["span"]) =>
    child.startByte >= parent.startByte && child.endByte <= parent.endByte && child.startByte < child.endByte;
  const moduleToken = { spelling: facts.module.spelling, span: facts.module.nameSpan };
  const useTokens = [facts.use.module, facts.use.target, ...(facts.use.alias ? [facts.use.alias] : [])];
  if (module[0]!.name === null || rustIdentifierName(module[0]!.name!) !== facts.module.name
    || rustIdentifierName(moduleToken.spelling) !== facts.module.name || !sameSpan(module[0]!.span, facts.module.span)
    || !within(moduleToken.span, facts.module.span) || tokenAt(source, moduleToken) !== moduleToken.spelling
    || !sameSpan(imports[0]!.span, facts.use.span)
    || !useTokens.every(token => within(token.span, facts.use.span) && tokenAt(source, token) === token.spelling)) return false;
  const importText = Buffer.from(source).subarray(facts.use.span.startByte, facts.use.span.endByte).toString("utf8");
  const binding = /^use\s+([^\s:]+)\s*::\s*([^\s:;]+)(?:\s+as\s+([^\s;]+))?\s*;$/u.exec(importText);
  return binding?.[1] === facts.use.module.spelling && binding?.[2] === facts.use.target.spelling
    && (binding?.[3] ?? null) === (facts.use.alias?.spelling ?? null);
}

function requireSharedStateReplay(capture: Capture, previous: Capture | undefined, facts: RootFacts) {
  const current = capture.nnCode.stdout;
  requireReceipt(previous && previous.sourceGroup === capture.sourceGroup && previous.nnCode.exit === capture.nnCode.exit
    && isDeepStrictEqual(previous.sourceBytes, capture.sourceBytes),
  "Rust pinned-call v2 requires the same pinned source and original request");
  const original = previous.nnCode.stdout;
  const requestIdentity = ({ repository: _repository, ...request }: Report["request"]) => request;
  const sourceIdentity = ({ trace }: Report) => ({
    tree: trace.tree,
    observations: trace.observations.map(({ receipt: _receipt, operations: _operations, ...observation }) => observation),
    ast: trace.astObservations.map(({ receipt: _receipt, selectedBy: _selectedBy, ...observation }) => observation),
  });
  requireReceipt(isDeepStrictEqual(requestIdentity(original.request), requestIdentity(current.request))
    && isDeepStrictEqual(sourceIdentity(original), sourceIdentity(current))
    && isDeepStrictEqual(previous.oracle, capture.oracle),
  "Rust pinned-call v2 requires the original request, Git objects, AST and compiler witness");
  const projected = original.modelSelections.map(step => ({
    stage: step.stage, selected: step.selected, reason: step.reason,
    rawScores: step.rawScores,
    vectors: step.vectors.map(row => {
      if (step.stage !== "module_choice") return row;
      const signed = rustIdentifierName(facts.use.module.spelling) === facts.module.name ? 0.5 : -0.5;
      const vector = [...row.vector];
      vector[16] = signed;
      return { ...row, vector };
    }),
  }));
  requireReceipt(isDeepStrictEqual(projected, current.modelSelections.map(({ stage, selected, reason, rawScores, vectors }) =>
    ({ stage, selected, reason, rawScores, vectors }))), "Rust pinned-call v2 projection differs outside the shared observed comparison");
}

function oracleBinds(hir: string, file: string, call: Call, expected: string) {
  const span = call.calleePathSpan;
  const loc = `span: ${file}:${span.startLine}:${span.startCol}: ${span.endLine}:${span.endCol} (#0),`;
  for (const suffix of hir.split(loc).slice(1)) {
    const result = /^\s+res: (?:Local\(|Def\(\s+Fn,\s+DefId\([^\r\n]+?\))/u.exec(suffix)?.[0];
    if (expected === "Local" ? result?.includes("res: Local(") : result?.endsWith("::" + expected + ")")) return true;
  }
  return false;
}

function commandMatches(capture: Capture) {
  const { request, model, models } = capture.nnCode.stdout;
  if (!("name" in request.entry) || basename(capture.nnCode.argv[0] ?? "") !== "nn-code") return false;
  const allowed = ["calls", "--language", "rust", "--repo", request.repository, "--revision", request.revision,
    "--crate-root", request.crateRoot, "--max-depth", String(request.maxDepth), "--scope", request.scope.join(","),
    "--entry-file", request.crateRoot, "--entry-symbol", request.entry.name,
    "--model-package", model.packageRef, "--module-layout-model-package", models.layout.packageRef,
    "--calls-model-package", models.calls.packageRef, "--capture-source", "--no-log"];
  return isDeepStrictEqual(capture.nnCode.argv.slice(1), allowed);
}

function checkPinnedReadChain(result: Report) {
  const { request, trace, moduleSelections, modelSelections } = result;
  const { tree, observations, astObservations, layoutResult } = trace;
  const root = observations[0];
  const selectionByReceipt = new Map(moduleSelections.map(step => [step.stepRef, step.selected]));
  const sourceReceipts = trace.retainedSources ?? [];
  if (!tree || !root || sourceReceipts.length !== observations.filter(item => item.state === "blob_observed").length
    || selectionByReceipt.get(root.receipt) !== "observe_root" || root.role !== "root"
    || root.operations[2]?.output !== tree + "\n"
    || !isDeepStrictEqual(root.operations[2]?.argv.slice(6), ["rev-parse", "--verify", "--end-of-options", request.revision + "^{tree}"])) return false;
  const readReceipts = new Set<string>();
  for (const observation of observations) {
    if (readReceipts.has(observation.receipt)) return false;
    readReceipts.add(observation.receipt);
    const rootRead = observation === root;
    if (!rootRead && (observation.role === "root" || selectionByReceipt.get(observation.receipt) !== "inspect_" + observation.role
      || observation.file !== layoutResult?.paths[observation.role])) return false;
    if (!observation.operations.every(read => read.exit === 0 && read.error === null
      && isDeepStrictEqual(read.argv.slice(0, 6), ["/usr/bin/git", "-C", request.repository, "--literal-pathspecs", "-c", "protocol.allow=never"]))) return false;
    let parent = tree;
    let index = rootRead ? 3 : 0;
    let missing = false;
    const path = observation.file.split("/");
    for (const [componentIndex, component] of path.entries()) {
      const listing = observation.operations[index++];
      if (!listing || !isDeepStrictEqual(listing.argv.slice(6), ["ls-tree", "-z", "--full-tree", parent, "--", component])) return false;
      if (listing.output === "") {
        missing = true;
        break;
      }
      const match = /^(040000|100644|100755) (tree|blob) ([0-9a-f]+)\t([^\0]+)\0$/u.exec(listing.output ?? "");
      const directory = componentIndex < path.length - 1;
      if (!match || match[4] !== component || (directory ? match[1] !== "040000" || match[2] !== "tree"
        : match[1] === "040000" || match[2] !== "blob")) return false;
      parent = match[3]!;
    }
    if (missing) {
      if (observation.state !== "missing" || observation.blob !== null || observation.operations.length !== index) return false;
    } else {
      const size = observation.operations[index++];
      const blob = observation.operations[index++];
      if (observation.state !== "blob_observed" || observation.blob !== parent || !size || !blob
        || size.output !== observation.bytes + "\n" || blob.output !== null || blob.outputBytes !== observation.bytes
        || !isDeepStrictEqual(size.argv.slice(6), ["cat-file", "-s", parent])
        || !isDeepStrictEqual(blob.argv.slice(6), ["cat-file", "blob", parent]) || observation.operations.length !== index) return false;
    }
  }
  const rootAst = astObservations[0];
  if (!rootAst || rootAst.file !== request.crateRoot || rootAst.receipt !== root.receipt || rootAst.selectedBy !== root.receipt
    || rootAst.sourceLayout === null || rootAst.reason !== null || !modelSelections.every((step, index) => step.stage === stages[index])) return false;
  const parse = modelSelections.find(step => step.stage === "target_parse");
  if (!parse) return astObservations.length === 1;
  const target = terminalFile(result);
  const targetAst = astObservations[1];
  return astObservations.length === 2 && targetAst?.file === target && targetAst.selectedBy === parse.stepRef
    && parse.selected === "parse@" + target && targetAst.sourceLayout !== null && targetAst.reason === null
    && observations.some(read => read.file === target && read.state === "blob_observed" && read.receipt === targetAst.receipt);
}

function compilerRejectsImport(oracle: Capture["oracle"], facts: RootFacts, result: Report, rootSource: string) {
  const error = oracle.compilerError;
  const target = facts.use.target;
  const module = facts.use.module;
  const { stderr, exit } = oracle.compiler;
  if (exit === 0 || !error || !stderr.includes("error[" + error + "]")) return false;
  const exactModule = rustIdentifierName(module.spelling) === facts.module.name;
  const token = error === "E0603" ? target : module;
  const prefix = Buffer.from(rootSource).subarray(0, token.span.startByte).toString("utf8").split("\n");
  const location = result.request.crateRoot + ":" + prefix.length + ":" + (Array.from(prefix.at(-1)!).length + 1);
  if (!stderr.includes(" --> " + location + "\n")) return false;
  if (error === "E0603") {
    const file = terminalFile(result);
    return file && exactModule && stderr.includes("function `" + target.spelling + "` is private") && stderr.includes(" --> " + file + ":");
  }
  return error === "E0432" && (exactModule
    ? stderr.includes("unresolved import `" + module.spelling + "::" + target.spelling + "`")
    : stderr.includes("unresolved import `" + module.spelling + "`"));
}

function candidateProjection(candidateRef: string) {
  if (candidateRef.startsWith("imported@")) return { candidateKind: "relation", optionSemantics: "judge=imported" };
  if (candidateRef.startsWith("local@")) return { candidateKind: "relation", optionSemantics: "judge=local" };
  if (candidateRef === "judge_unknown") return { candidateKind: "relation", optionSemantics: "judge=unknown" };
  return { candidateKind: /^(?:module|parse|inspect)@/u.test(candidateRef) ? "action" : "control", optionSemantics: candidateRef };
}

function terminalFile(result: Report) {
  const layout = result.trace.layoutResult;
  if (layout?.valid && layout.proposal === "unique_flat") return layout.paths.flat;
  if (layout?.valid && layout.proposal === "unique_directory") return layout.paths.directory;
  return null;
}

function expectedGold(result: Report, stage: ModelStep["stage"], facts: RootFacts, vectors: ReturnType<typeof vectorsFor>,
  oracle: Capture["oracle"]) {
  switch (stage) {
    case "module_choice":
      return facts.module.name === rustIdentifierName(facts.use.module.spelling) ? "module@" + facts.module.nameSpan.startByte : "DEFER";
    case "target_parse":
      return "parse@" + terminalFile(result);
    case "inner_inspect": {
      const edge = result.edges[0];
      return edge && "inspect@imported@" + edge.target.file + ":" + edge.targetSpan.startByte + ":" + edge.targetSpan.endByte;
    }
    case "terminal":
      return result.edges.length === 2 ? "RETURN" : "DEFER";
    case "first_edge":
      if (oracle.first === "Local") return vectors.find(row => row.candidateRef.startsWith("local@"))?.candidateRef;
      if (!oracle.compilerError && oracle.first?.includes("::")) return vectors.find(row => row.vector[17] === 1)?.candidateRef;
      return "judge_unknown";
  }
}

function vectorsFor(result: Report, step: ModelStep, index: number, facts: RootFacts, call: Call,
  target: TargetFacts | null, sources: Capture["sourceBytes"]) {
  const stepIndex = stages.indexOf(step.stage);
  const moduleMatch = Number(rustIdentifierName(facts.use.module.spelling) === facts.module.name);
  const name = rustIdentifierName(call.calleeSpelling);
  const importName = rustIdentifierName(facts.use.target.spelling);
  const visibleName = rustIdentifierName((facts.use.alias ?? facts.use.target).spelling);
  const bindings = call.bindings.filter(binding => rustIdentifierName(binding.spelling) === name);
  const patterns = bindings.filter(binding => binding.kind === "pattern").length;
  const coverage = index < 2 || step.stage === "inner_inspect" ? -1
    : step.stage === "terminal" ? 1 : Number(target?.symbols.filter(symbol => rustIdentifierName(symbol.name) === importName).length === 1);
  const closed = index === 0 ? -1 : 1;
  const edgeCount = step.stage === "terminal" ? 2 : step.stage === "inner_inspect" ? 1 : 0;
  const requiredSteps = index === 0 ? 1 : result.moduleSelections.length + index + Number(step.stage === "terminal");
  const frontier = step.stage === "terminal" || step.stage === "first_edge" && coverage === 1 ? 0 : 1;
  return step.vectors.map(({ candidateRef }) => {
    const name = candidateRef.split("@")[0]!;
    const action = actions.indexOf(name);
    requireReceipt(action >= 0 && stepIndex >= 0, "invalid Rust pinned-call stage or candidate");
    const vector = Array<number>(64).fill(0);
    vector[action] = 1;
    vector[8 + stepIndex] = 1;
    if (name === "module" || name === "imported" || name === "local") {
      vector[20] = patterns / (patterns + 1);
      vector[21] = Number(bindings.length > 0);
    }
    if (name === "module" || name === "imported") vector[16] = moduleMatch;
    if (result.model.encoderVersion === RUST_PINNED_CALL_STATE_ENCODER_VERSION && step.stage === "module_choice") {
      vector[16] = moduleMatch ? 0.5 : -0.5;
    }
    if (name === "local") {
      requireReceipt(target?.local.some(candidate => candidate.ref === candidateRef), "unobserved Rust local binding candidate");
      vector[18] = 1;
    }
    if (name === "imported") {
      const span = /^imported@(.+):(\d+):(\d+)$/u.exec(candidateRef);
      requireReceipt(span && target && span[1] === target.file, "unobserved Rust imported declaration candidate");
      const spelling = Buffer.from(sources[target.file] ?? "").subarray(Number(span[2]), Number(span[3])).toString("utf8");
      const declaration = target.symbols.find(symbol => rustIdentifierName(symbol.name) === rustIdentifierName(spelling));
      requireReceipt(declaration && (declaration.visibility === "pub" || declaration.visibility === "private"),
        "Rust pinned-call TRAIN requires explicit public or private declaration facts");
      vector[17] = Number(rustIdentifierName(spelling) === importName);
      vector[18] = Number(rustIdentifierName(call.calleeSpelling) === visibleName);
      vector[19] = 1;
      vector[22] = Number(declaration.visibility === "pub");
    }
    vector.splice(23, 5, coverage, closed, edgeCount / 2, (10 - requiredSteps) / 10, frontier);
    const missingMode = missingValues.filter(([slotIndex]) => vector[slotIndex] === -1)
      .map(([slotIndex, block, fieldRef]) => ({ slotIndex, block, fieldRef, fill: -1, reason: "not_requested" }));
    return { candidateRef, vector, missingMode };
  });
}

export async function requireRustPinnedCallFitReceipts(corpus: UnifiedRunnerCorpusConfig,
  student: readonly StudentGroup[], labels: ReadonlyMap<string, SupervisionRow>, encoderVersion: string) {
  const { rustPinnedCallObservationRowsPath: capturePath, rustPinnedCallDiagnosticPackagePaths: paths,
    rustPinnedCallPreviousObservationRowsPath: predecessor } = corpus;
  const sharedState = encoderVersion === RUST_PINNED_CALL_STATE_ENCODER_VERSION;
  requireReceipt(typeof capturePath === "string" && Array.isArray(paths) && paths.length > 0, "Rust pinned-call requires actual capture and diagnostic assets");
  const [capturesRaw, ...loaded] = await Promise.all([readFile(resolve(capturePath), "utf8"),
    ...paths.map(path => loadRustPinnedCallModel(resolve(path)))]);
  const captures = capturesRaw.trim().split(/\r?\n/u).map(line => JSON.parse(line) as Capture);
  const previous = sharedState && predecessor
    ? (await readFile(resolve(predecessor), "utf8")).trim().split(/\r?\n/u).map(line => JSON.parse(line) as Capture) : [];
  const previousById = new Map(previous.map(capture => [capture.requestRef, capture]));
  const packs = new Map(loaded.map(pkg => [pkg.model.packageRef, pkg]));
  const byStep = new Map(student.map(group => [group.stepId, group]));
  requireReceipt(packs.size === loaded.length && loaded.every(pkg => pkg.model.diagnostic && pkg.model.encoderVersion === encoderVersion)
    && byStep.size === student.length,
    "Rust pinned-call requires distinct diagnostic assets and groups");
  if (sharedState) {
    const mapped = new Set(captures.map(capture => capture.replayOf));
    requireReceipt(previous.length === 9 && previousById.size === 9 && captures.length === 9 && mapped.size === 9
      && !mapped.has(undefined) && student.length === 32, "Rust pinned-call v2 requires all original source-bound captures");
  }
  const seen = new Set<string>();
  const originalSteps = new Map<string, string>();
  for (const capture of captures) {
    const { nnCode, oracle, requestRef, sourceBytes, sourceGroup } = capture;
    const result = nnCode.stdout;
    const { trace, request, model, modelSelections, edges } = result;
    const pack = packs.get(model.packageRef);
    const facts = trace.rootFacts as RootFacts | null;
    const target = trace.targetFacts as TargetFacts | null;
    const call = facts?.body.candidates[0];
    const rootSource = sourceBytes[request.crateRoot];
    const rootObservation = trace.observations[0];
    const sourceReceipts = new Map(trace.retainedSources?.map(receipt => [receipt.file, receipt]) ?? []);
    requireReceipt(capture.partition === "TRAIN" && pack && commandMatches(capture) && trace.requestRef === requestRef
      && result.schema === "nnanything.nn-code.rust-pinned-call.v1" && isDeepStrictEqual(model, pack.model)
      && result.models.layout.version === RUST_MODULE_LAYOUT_BALANCED_VERSION && result.models.calls.version === RUST_CALL_RELATION_PAIRED_VERSION
      && (nnCode.exit === 0 ? result.status === "achieved" && edges.length === 2 : nnCode.exit === 2 && result.status === "incomplete")
      && facts && facts.body.candidates.length === 1 && call && rootSource && rootObservation?.file === request.crateRoot
      && rootObservation.bytes === Buffer.byteLength(rootSource) && rootObservation.receipt === call.sourceReceipt
      && trace.tree && trace.resources.paths <= 3 && trace.resources.ast <= 2 && trace.resources.groups <= 10
      && [facts.use.module, facts.use.target, ...(facts.use.alias ? [facts.use.alias] : [])].every(token => tokenAt(rootSource, token) === token.spelling)
      && trace.observations.every(observation => {
        if (!request.scope.includes(observation.file)) return false;
        if (observation.state !== "blob_observed") return !sourceReceipts.has(observation.file);
        const receipt = sourceReceipts.get(observation.file);
        const source = sourceBytes[observation.file];
        return receipt && typeof source === "string" && observation.bytes === Buffer.byteLength(source)
          && receipt.oid === observation.blob && receipt.receipt === observation.receipt
          && receipt.sourceBase64 === Buffer.from(source).toString("base64");
      }),
    `Rust pinned-call source, process or request mismatch: ${requestRef}`);
    const { compiler } = oracle;
    requireReceipt(checkPinnedReadChain(result), `Rust pinned-call Git or AST causal chain is invalid: ${requestRef}`);
    const predecessorCapture = capture.replayOf === undefined ? undefined : previousById.get(capture.replayOf);
    if (sharedState) {
      requireReceipt(rootTokensBelongToAst(result, facts, rootSource), `Rust pinned-call module or use token disagrees with root AST: ${requestRef}`);
      requireSharedStateReplay(capture, predecessorCapture, facts);
    }
    requireReceipt(compiler.argv.includes("unpretty=hir-tree") && (oracle.compilerError
      ? compilerRejectsImport(oracle, facts, result, rootSource)
      : compiler.exit === 0 && oracle.first && oracleBinds(compiler.stdout, request.crateRoot, call, oracle.first))
      && (edges.length < 2 || oracle.inner && oracleBinds(compiler.stdout, edges[1]!.source, edges[1]!.call, oracle.inner)),
    `Rust pinned-call independent compiler witness mismatch: ${requestRef}`);
    for (const [index, step] of modelSelections.entries()) {
      const group = byStep.get(step.stepRef);
      const label = group && labels.get(group.group_id);
      const vectors = vectorsFor(result, step, index, facts, call, target, sourceBytes);
      const actual = scoreTsJsSymbolGroup(vectors, pack.tensors);
      const gold = expectedGold(result, step.stage, facts, vectors, oracle);
      const refs = vectors.map(row => row.candidateRef);
      const firstCount = target ? target.symbols.length + target.local.length + 2 : 2;
      requireReceipt(group && label && group.requestRef === requestRef && group.sourceGroup === sourceGroup && group.language === "rust"
        && !seen.has(step.stepRef) && step.stepRef === requestRef + ":composition:" + index && group.partition === "TRAIN"
        && refs.length === new Set(refs).size && refs.includes("DEFER") && refs.length === (step.stage === "first_edge" ? firstCount : 2)
        && gold && vectors.some(row => row.candidateRef === gold) && isDeepStrictEqual(label.goldAllowedCandidateRefs, [gold])
        && isDeepStrictEqual(step.vectors, vectors) && (actual.selected?.candidateRef ?? null) === step.selected
        && isDeepStrictEqual(actual.scores, step.rawScores) && actual.reason === step.reason
        && isDeepStrictEqual(group.candidates, vectors.map(({ candidateRef, missingMode, vector }) => ({
          candidateRef, input: vector, missingMode, ...candidateProjection(candidateRef),
        }))),
      `Rust pinned-call stage or independent label differs from public receipt: ${step.stepRef}`);
      seen.add(step.stepRef);
      const originalStep = predecessorCapture?.nnCode.stdout.modelSelections[index];
      if (originalStep) originalSteps.set(group.group_id, originalStep.stepRef);
    }
  }
  requireReceipt(captures.length > 0 && seen.size === student.length, "Rust pinned-call corpus is missing actual observed groups");
  return originalSteps;
}
