import { readFile } from "node:fs/promises";
import { basename, isAbsolute, posix, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { encodeRustModuleDecision, type runRustModuleLayout } from "../adapters/cli/rust-module-layout.js";
import { scoreTsJsSymbolGroup } from "../adapters/cli/tsjs-symbol-candidate-evidence.js";
import type { UnifiedTensors } from "./unified-forward.js";
import { loadUnifiedModelPackageFromFile, RUST_MODULE_LAYOUT_DIAGNOSTIC_VERSION, RUST_MODULE_LAYOUT_ENCODER_VERSION,
  RUST_MODULE_LAYOUT_FROZEN_VERSION, RUST_MODULE_LAYOUT_MODEL_ID } from "./unified-model-package.js";
import type { StudentGroup } from "./unified-student-converter.js";
import type { SupervisionRow } from "./unified-supervision-converter.js";
import { UnifiedTrainDataError } from "./unified-train-config.js";

type State = Parameters<typeof encodeRustModuleDecision>[2];
type Choice = Parameters<typeof encodeRustModuleDecision>[1][number];
type PublicReport = Extract<Awaited<ReturnType<typeof runRustModuleLayout>>, { model: { version: string } }>;
type Read = PublicReport["trace"]["observations"][number];
type Raw = { argv: string[]; exit: number; stdout: PublicReport };
type Capture = { partition: string; sourceGroup: string; source: string; frozen: Raw; diagnostic: Raw; comparison: Raw | null };
type Oracle = { partition: string; sourceGroup: string; revision: string; tree: string; root: string; declarationSymbol: string;
  terminal: Choice; compiler: { argv: string[]; exit: number; stdout: string; stderr: string };
  roles: readonly { path: string; state: State["flat"]; blob?: string; witnesses: { argv: string[]; exit: number; stdout: string }[] }[] };

function demand(condition: unknown, message: string): asserts condition {
  if (!condition) throw new UnifiedTrainDataError(message);
}

function compareArgv(raw: Raw, packagePath: string) {
  const { repository, revision, crateRoot, scope, name } = raw.stdout.request;
  return isAbsolute(raw.argv[0]!) && basename(raw.argv[0]!) === "nn-code" && isAbsolute(repository)
    && isDeepStrictEqual(raw.argv.slice(1), ["symbols", "--language", "rust", "--repo", repository, "--revision", revision,
      "--crate-root", crateRoot, "--scope", scope.join(","), "--symbol", name, "--module-layout", "--capture-source",
      "--model-package", resolve(packagePath), "--no-log"]);
}

function verifyLookup(read: Read, view: string, root: string, operations: Read["operations"] = read.operations) {
  const fixed = ["/usr/bin/git", "-C", root, "--literal-pathspecs", "-c", "protocol.allow=never"];
  let tree = view;
  let index = 0;
  const components = read.path.split("/");
  function taken(args: string[]) {
    const response = operations[index++];
    demand(response && isDeepStrictEqual(response.argv, [...fixed, ...args]), "Rust module read tried a different Git operation");
    return response;
  }
  function stop(state: Read["state"]) {
    demand(state === read.state && index === operations.length, "Rust module read has different state or unexpected Git operations");
  }
  for (const [slot, component] of components.entries()) {
    const operation = taken(["ls-tree", "-z", "--full-tree", tree, "--", component]);
    if (operation.exit !== 0 || operation.output === null) return stop("io_failed");
    if (operation.output === "") return stop("missing");
    const entry = /^([0-7]{6}) (blob|tree|commit) ([0-9a-f]+)\t([^\0]+)\0$/u.exec(operation.output);
    demand(entry?.[4] === component && entry[3]?.length === view.length && operation.outputBytes === Buffer.byteLength(operation.output),
      "Rust module literal lookup does not prove its path component");
    const [, mode, type, target] = entry;
    if (slot < components.length - 1) {
      if (mode !== "040000" || type !== "tree") return stop("ancestor_kind");
      tree = target!;
      continue;
    }
    if (type !== "blob" || mode !== "100644" && mode !== "100755") return stop("wrong_kind");
    demand(read.blob === target, "Rust module read does not match its observed blob");
    const size = taken(["cat-file", "-s", target!]);
    if (size.exit !== 0 || !/^\d+\n$/u.test(size.output ?? "")) return stop("io_failed");
    demand(Number(size.output) === read.bytes, "Rust module blob length differs from its Git receipt");
    if (read.bytes! > 256 * 1024) return stop("read_limited");
    const body = taken(["cat-file", "blob", target!]);
    if (body.exit !== 0 || body.outputBytes !== read.bytes) return stop("io_failed");
    return stop("blob_observed");
  }
  throw new UnifiedTrainDataError("Rust module read did not reach a path outcome");
}

export async function requireRustModuleFitReceipts(observationPath: string | undefined, oraclePath: string | undefined,
  diagnosticPaths: readonly string[] | undefined, student: readonly StudentGroup[], labels: ReadonlyMap<string, SupervisionRow>,
  frozenPath: string, frozenTensors: UnifiedTensors) {
  demand(observationPath && oraclePath && diagnosticPaths?.length === 2
    && new Set(diagnosticPaths).size === 2, "Rust module training needs original captures, two diagnostic packages, and independent oracles");
  try {
    const [observations, oracles, ...controls] = await Promise.all([
      readFile(resolve(observationPath), "utf8"),
      readFile(resolve(oraclePath), "utf8"),
      ...diagnosticPaths.map(path => loadUnifiedModelPackageFromFile(resolve(path))),
    ] as const);
    const captures = observations.split(/\r?\n/u).filter(Boolean).map(line => JSON.parse(line) as Capture);
    const oraclesList = oracles.split(/\r?\n/u).filter(Boolean).map(line => JSON.parse(line) as Oracle);
    const witnesses = new Map(oraclesList.map(row => [row.sourceGroup, row]));
    const expected = new Map(student.map(group => [group.stepId, group]));
    demand(captures.length > 0 && captures.length === witnesses.size && captures.length === oraclesList.length,
      "Rust module capture and oracle families differ");
    demand(controls.every(({ package: pkg }) => pkg.modelId === RUST_MODULE_LAYOUT_MODEL_ID
      && pkg.encoderVersion === RUST_MODULE_LAYOUT_ENCODER_VERSION && pkg.version === RUST_MODULE_LAYOUT_DIAGNOSTIC_VERSION),
    "Rust module diagnostic identity differs");
    for (const capture of captures) {
      const { sourceGroup, frozen, diagnostic, comparison } = capture;
      const initial = frozen.stdout;
      const observed = diagnostic.stdout;
      const witness = witnesses.get(sourceGroup);
      const { request, trace } = observed;
      demand(capture.partition === "TRAIN" && witness?.partition === "TRAIN" && witness.tree === trace.tree
        && witness.roles.length === 2 && witness.root === request.crateRoot && witness.revision === request.revision
        && witness.declarationSymbol === trace.declaration?.name && witness.compiler.argv[0] === "rustc"
        && witness.compiler.argv.at(-1) === posix.join(request.repository, request.crateRoot)
        && (witness.compiler.exit === 0 || trace.roleStatus.flat === "missing" && trace.roleStatus.directory === "missing"
          && witness.compiler.stderr.includes("E0583") || witness.compiler.stderr.includes("E0761")),
      `Rust module capture without the same tree and compiler witness: ${sourceGroup}`);
      demand(isDeepStrictEqual(initial.request, request) && initial.model.modelId === RUST_MODULE_LAYOUT_MODEL_ID
        && initial.model.encoderVersion === RUST_MODULE_LAYOUT_ENCODER_VERSION && initial.model.version === RUST_MODULE_LAYOUT_FROZEN_VERSION
        && initial.model.packageRef === resolve(frozenPath) && !initial.model.diagnostic && compareArgv(frozen, frozenPath)
        && initial.trace.observations.length === 0 && initial.modelSelections.length === 1,
      `Rust module initial group is not from the genuine frozen package: ${sourceGroup}`);
      const root = trace.observations[0];
      demand(root?.role === "root" && root.state === "blob_observed" && root.tree === witness.tree
        && root.blob === trace.retainedRoot?.blob && trace.retainedRoot?.text === capture.source
        && trace.retainedRoot.tree === witness.tree && trace.retainedRoot.file === request.crateRoot
        && root.path === request.crateRoot && root.bytes === Buffer.byteLength(capture.source)
        && Buffer.from(capture.source).subarray(trace.declaration!.nameSpan.startByte, trace.declaration!.nameSpan.endByte)
          .toString("utf8") === trace.declaration?.spelling,
      `Rust module capture has no retained declaration proof: ${sourceGroup}`);
      const base = posix.dirname(request.crateRoot);
      const paths = { flat: posix.join(base, witness.declarationSymbol + ".rs"),
        directory: posix.join(base, witness.declarationSymbol, "mod.rs") };
      const [flat, directory] = witness.roles;
      demand(flat?.path === paths.flat && directory?.path === paths.directory, `Rust module oracle derives a different layout: ${sourceGroup}`);
      const terminal: Choice = flat.state === "missing" && directory.state === "missing" ? "absent"
        : flat.state === "blob_observed" && directory.state === "missing" ? "unique_flat"
        : flat.state === "missing" && directory.state === "blob_observed" ? "unique_directory"
        : flat.state === "blob_observed" && directory.state === "blob_observed" ? "conflict" : "DEFER";
      demand(terminal === witness.terminal, `Rust module oracle terminal does not follow its evidence: ${sourceGroup}`);
      const beforeRoot: State = { flat: "role_not_established", directory: "role_not_established" };
      const first = initial.modelSelections[0]!;
      const rootVectors = encodeRustModuleDecision("root", ["observe_root", "DEFER"], beforeRoot, false);
      checkStep(first, rootVectors, "observe_root", frozenTensors, sourceGroup, null);
      verifyDiagnostic(diagnostic, 0, true);
      if (comparison) verifyDiagnostic(comparison, 1, false);
      witnesses.delete(sourceGroup);

      function checkStep(step: PublicReport["modelSelections"][number], vectors: ReturnType<typeof encodeRustModuleDecision>,
        gold: Choice, tensors: UnifiedTensors, family: string, tree: string | null, bind = true) {
        const scored = scoreTsJsSymbolGroup(vectors, tensors);
        demand(isDeepStrictEqual(step.vectors, vectors) && isDeepStrictEqual(step.candidates, vectors.map(row => row.candidateRef))
          && isDeepStrictEqual(step.rawScores, scored.scores) && (scored.selected?.candidateRef ?? null) === step.selected
          && scored.reason === step.reason, `Rust module step differs from the true encoded score: ${family}`);
        if (!bind) return;
        const group = expected.get(step.stepRef);
        demand(group?.sourceGroup === family && group.partition === "TRAIN" && group.language === "rust"
          && group.candidateGroupRef === step.stepRef && isDeepStrictEqual(group.evidenceRefs, tree === null ? [] : [tree])
          && isDeepStrictEqual(group.candidates, vectors.map(row => ({ candidateRef: step.stepRef + ":" + row.candidateRef,
            optionSemantics: row.candidateRef, candidateKind: row.candidateRef.startsWith("observe") || row.candidateRef.startsWith("inspect")
              ? "action" : "control", input: row.vector, missingMode: row.missingMode })))
          && isDeepStrictEqual(labels.get(group.group_id)?.goldAllowedCandidateRefs, [step.stepRef + ":" + gold]),
        `Rust module step mismatches the admitted candidate group or independent supervision: ${family}`);
        expected.delete(step.stepRef);
      }

      function verifyDiagnostic(raw: Raw, controlIndex: number, bind: boolean) {
        const control = controls[controlIndex]!;
        const { model, modelSelections, trace: captured } = raw.stdout;
        demand(model.modelId === RUST_MODULE_LAYOUT_MODEL_ID && model.encoderVersion === RUST_MODULE_LAYOUT_ENCODER_VERSION
          && model.version === RUST_MODULE_LAYOUT_DIAGNOSTIC_VERSION && model.diagnostic
          && model.packageRef === control.packagePath && compareArgv(raw, control.packagePath)
          && isDeepStrictEqual(raw.stdout.request, request) && captured.tree === witness!.tree
          && isDeepStrictEqual(captured.retainedRoot, trace.retainedRoot) && isDeepStrictEqual(captured.declaration, trace.declaration),
        `Rust module diagnostic capture changed scope, model or root: ${sourceGroup}`);
        const [rootStep, ...following] = modelSelections;
        const [rootRead, ...remaining] = captured.observations;
        const rootBound = rootRead?.operations.filter(operation => operation.argv.includes("rev-parse") && operation.argv.includes("--verify")) ?? [];
        demand(rootStep?.stage === "root" && rootStep.selected === "observe_root" && rootStep.stepRef === rootRead?.stepRef
          && rootBound.length === 1 && rootBound[0]?.output?.trim() === witness!.tree && rootBound[0]?.exit === 0,
        `Rust module diagnostic did not select and observe its actual root: ${sourceGroup}`);
        const rootPath = rootRead.operations[0]?.output?.trimEnd();
        demand(rootPath && isAbsolute(rootPath) && rootRead.operations[0]?.argv.at(-1) === "--show-toplevel"
          && rootRead.operations[1]?.argv.at(-1) === "--show-object-format" && rootRead.operations[2] === rootBound[0],
        `Rust module diagnostic did not bind its repository and tree: ${sourceGroup}`);
        verifyLookup(rootRead, witness!.tree, rootPath, rootRead.operations.slice(3));
        checkStep(rootStep, rootVectors, "observe_root", control.package.tensors, sourceGroup, null, false);
        const state: State = { flat: request.scope.includes(paths.flat) ? "unselected" : "denied",
          directory: request.scope.includes(paths.directory) ? "unselected" : "denied" };
        for (const [index, step] of following.entries()) {
          const pending = (["flat", "directory"] as const).filter(role => state[role] === "unselected");
          if (pending.length) {
            const options = pending.map(role => role === "flat" ? "inspect_flat" as const : "inspect_directory" as const);
            checkStep(step, encodeRustModuleDecision("inspection", [...options, "DEFER"], state, true), options[0]!,
              control.package.tensors, sourceGroup, witness!.tree, bind);
            const read = remaining.shift();
            const role = step.selected === "inspect_flat" ? "flat" : step.selected === "inspect_directory" ? "directory" : null;
            const independently = role === "flat" ? flat! : directory!;
            demand(role !== null && pending.includes(role) && step.stage === "inspection"
              && read?.stepRef === step.stepRef && read.role === role && read.path === paths[role] && read.tree === witness!.tree
              && read.state === independently.state && (read.blob ?? null) === (independently.blob ?? null)
              && read.operations.every(operation => operation.argv.includes("ls-tree") || operation.argv.includes("cat-file")),
            `Rust module inspection is not bound to the winning action and observed tree: ${sourceGroup}`);
            verifyLookup(read, witness!.tree, rootPath);
            state[role] = read.state;
          } else {
            demand(step.stage === "terminal" && index === following.length - 1 && remaining.length === 0
              && isDeepStrictEqual(state, captured.roleStatus), `Rust module terminal lost real role evidence: ${sourceGroup}`);
            checkStep(step, encodeRustModuleDecision("terminal", ["unique_flat", "unique_directory", "absent", "conflict", "DEFER"], state, true),
              terminal, control.package.tensors, sourceGroup, witness!.tree, bind);
          }
        }
        demand(following.at(-1)?.stage === "terminal", `Rust module diagnostic did not capture a terminal group: ${sourceGroup}`);
      }
    }
    demand(expected.size === 0 && witnesses.size === 0, "Rust module groups or oracle rows lack an actual capture");
  } catch (error) {
    if (error instanceof UnifiedTrainDataError) throw error;
    throw new UnifiedTrainDataError(`Rust module observation binding failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}
