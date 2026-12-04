import { randomUUID } from "node:crypto";
import { posix } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { EncoderMissingMode } from "../../training/unified-encoder.js";
import {
  loadUnifiedModelPackageFromFile, MODEL_INCOMPATIBLE, MODEL_NOT_FOUND, RUST_MODULE_LAYOUT_BALANCED_VERSION, RUST_MODULE_LAYOUT_DIAGNOSTIC_VERSION,
  RUST_MODULE_LAYOUT_ENCODER_VERSION, RUST_MODULE_LAYOUT_FROZEN_VERSION, RUST_MODULE_LAYOUT_MODEL_ID,
  RUST_MODULE_LAYOUT_TRAINED_VERSION, UnifiedModelPackageError,
} from "../../training/unified-model-package.js";
import { loadFeatureThresholdsFromFile, loadMissingModeTableFromFile, UNIFIED_FEATURE_THRESHOLDS_SCHEMA,
  UNIFIED_MISSING_MODE_SCHEMA } from "../../training/unified-thresholds.js";
import { child, makeTree, sourceRanges, stableRustc } from "./rust-body-syntax.js";
import { bindRustModuleGitTree, type RustModuleBlob } from "./rust-module-git-tree.js";
import { rustIdentifierName } from "./rust-source-observation.js";
import { observeRetainedRustSyntax } from "./rust-symbol-table-adapter.js";
import { scoreTsJsSymbolGroup } from "./tsjs-symbol-candidate-evidence.js";

type Request = { repository: string; revision: string; crateRoot: string; scope: readonly string[]; name: string };
type State = RustModuleBlob["state"] | "unselected" | "denied" | "role_not_established";
type Stage = "root" | "inspection" | "terminal";
type Role = "flat" | "directory";
type LayoutState = Record<Role, State>;
type Operation = Parameters<typeof bindRustModuleGitTree>[2][number];
const schema = "nnanything.nn-code.rust-module-layout.v1";
const steps = ["observe_root", "inspect_flat", "inspect_directory", "unique_flat", "unique_directory", "absent", "conflict", "DEFER"] as const;
type Action = typeof steps[number];
const states: readonly State[] = ["unselected", "denied", "missing", "ancestor_kind", "wrong_kind", "io_failed", "read_limited",
  "blob_observed", "role_not_established"];
const phase: readonly Stage[] = ["root", "inspection", "terminal"];
const roles = ["flat", "directory"] as const;
const unavailable = [[14, "G1", "no-layout-budget"], [33, "G4", "no-flat-scope"], [34, "G4", "no-directory-scope"]] as const;
const unavailableEntries = unavailable.map(([slotIndex, block, name]) => ({
  caseRef: "root." + name, block, slotIndex, fill: -1, reason: "not_requested",
}));
const unavailableSlots: readonly EncoderMissingMode[] = unavailable.map(([slotIndex, block, name]) => ({
  fieldRef: "root." + name, block, slotIndex, fill: -1, reason: "not_requested",
}));
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const namePattern = "(?:r#)?[A-Za-z_][A-Za-z_0-9]*";
const crateDeclaration = new RegExp("^(?:(?:pub(?:\\((?:crate|self)\\))?)\\s+)?mod\\s+(" + namePattern + ")\\s*;$", "du");

export function newRustModuleLayoutState(): LayoutState {
  return { flat: "role_not_established", directory: "role_not_established" };
}

export function isRustModulePath(path: string): boolean {
  return path.length <= 1024 && !/[\\,\p{Cc}\p{Cs}]/u.test(path)
    && path.split("/").every(component => component !== "" && component !== "." && component !== "..");
}

export function isRustModuleRevision(revision: string): boolean {
  if (/^(?:HEAD|[0-9a-f]{40}|[0-9a-f]{64})$/u.test(revision)) return true;
  return /^refs\/(?:heads|tags)\//u.test(revision)
    && !/[\u0000-\u0020\u007F~^:?*\[\\]|\.\.|@\{/u.test(revision)
    && !revision.endsWith(".")
    && revision.split("/").every(part => part.length > 0 && !part.startsWith(".") && !part.endsWith(".lock"));
}

export function rejectRustModuleLayout(request: unknown, reasonCode: string, stoppedAt: "request" | "model_load") {
  return { schema, request, status: "rejected", reasonCode, result: null, model: null, modelSelections: [],
    trace: { stoppedAt, observations: [], roleStatus: null } };
}

export function encodeRustModuleDecision(stage: Stage, options: readonly Action[], status: LayoutState, hasDeclaration: boolean) {
  return options.map(action => {
    const vector = Array<number>(64).fill(0);
    vector[steps.indexOf(action)] = 1;
    vector[8 + phase.indexOf(stage)] = 1;
    vector[11] = Number(action === "inspect_flat" || action === "unique_flat");
    vector[12] = Number(action === "inspect_directory" || action === "unique_directory");
    vector[13] = Number(action === "observe_root");
    vector[14] = hasDeclaration ? roles.filter(role => status[role] === "unselected").length / 2 : -1;
    vector[15 + states.indexOf(status.flat)] = 1;
    vector[24 + states.indexOf(status.directory)] = 1;
    vector[33] = hasDeclaration ? Number(status.flat !== "denied") : -1;
    vector[34] = hasDeclaration ? Number(status.directory !== "denied") : -1;
    vector[35] = Number(hasDeclaration);
    return { candidateRef: action, vector, missingMode: hasDeclaration ? [] : unavailableSlots };
  });
}

export async function loadRustModuleLayoutModel(path: string) {
  const loaded = await loadUnifiedModelPackageFromFile(path);
  const { modelId, version, encoderVersion, resources, calibration, adoption, route } = loaded.package;
  if (modelId !== RUST_MODULE_LAYOUT_MODEL_ID || encoderVersion !== RUST_MODULE_LAYOUT_ENCODER_VERSION
    || ![RUST_MODULE_LAYOUT_FROZEN_VERSION, RUST_MODULE_LAYOUT_DIAGNOSTIC_VERSION,
      RUST_MODULE_LAYOUT_TRAINED_VERSION, RUST_MODULE_LAYOUT_BALANCED_VERSION].includes(version)
    || route.domain !== "rust" || route.decisionKind !== "R" || calibration !== "uncalibrated" || adoption !== "not_applied"
    || resources.thresholdsSchema !== UNIFIED_FEATURE_THRESHOLDS_SCHEMA || resources.missingModeSchema !== UNIFIED_MISSING_MODE_SCHEMA) {
    throw new UnifiedModelPackageError(MODEL_INCOMPATIBLE, "incompatible Rust module layout model");
  }
  const [thresholds, missing] = await Promise.all([
    loadFeatureThresholdsFromFile(loaded.resolvedResources.thresholdsPath, encoderVersion),
    loadMissingModeTableFromFile(loaded.resolvedResources.missingModeTablePath),
  ]).catch((error: unknown) => {
    throw new UnifiedModelPackageError(MODEL_INCOMPATIBLE, error instanceof Error ? error.message : "invalid Rust module resources");
  });
  if (thresholds.route !== "rust/R" || !isDeepStrictEqual(missing.entries, unavailableEntries)) {
    throw new UnifiedModelPackageError(MODEL_INCOMPATIBLE, "incompatible Rust module layout resources");
  }
  return { model: { modelId, version, encoderVersion, packageRef: loaded.packagePath,
    diagnostic: version === RUST_MODULE_LAYOUT_DIAGNOSTIC_VERSION }, tensors: loaded.bind().tensors };
}

export async function observeRustModuleRoot(bytes: Buffer, file: string) {
  const source = (() => { try { return utf8.decode(bytes); } catch { return null; } })();
  if (source === null || source.startsWith("\uFEFF") || source.includes("\r")) return { reason: "RUST_MODULE_SOURCE_ENCODING_UNSUPPORTED" } as const;
  const rustcBin = await stableRustc().catch(() => null);
  if (!rustcBin) return { reason: "RUST_MODULE_TOOLCHAIN_UNAVAILABLE" } as const;
  const lines: string[] = [];
  const parsed = await observeRetainedRustSyntax(file, bytes, "2021", { rustcBin, observeLine: line => lines.push(line) });
  if (parsed.status !== "observed") return { reason: parsed.reasonCode } as const;
  const { crateHasAttributes, topLevelListComplete, topLevelItems } = parsed.sourceLayout;
  if (!topLevelListComplete || crateHasAttributes !== false
    || topLevelItems.some(item => item.hasAttributes !== false || item.kind === null || /^(?:MacCall|MacroDef|GlobalAsm)$/u.test(item.kind))) {
    return { reason: "RUST_MODULE_ROOT_SYNTAX_UNSUPPORTED" } as const;
  }
  return { syntax: parsed, lines } as const;
}

type ObservedRoot = Extract<Awaited<ReturnType<typeof observeRustModuleRoot>>, { syntax: unknown }>;

export function readRustExternalModuleDeclaration(bytes: Buffer, { syntax, lines }: ObservedRoot, name: string) {
  const { topLevelItems } = syntax.sourceLayout;
  const matching = topLevelItems.flatMap((item, index) => item.kind === "Mod" && item.name
    && rustIdentifierName(item.name) === name ? [{ item, index }] : []);
  if (matching.length !== 1) {
    return { reason: matching.length ? "RUST_MODULE_DECLARATION_AMBIGUOUS" : "RUST_MODULE_DECLARATION_NOT_OBSERVED" } as const;
  }
  const { item, index } = matching[0]!;
  const kind = child(makeTree(lines, index), "kind: Mod(");
  if (!kind?.children.some(field => field.text === "Unloaded,")) return { reason: "RUST_MODULE_DECLARATION_INLINE" } as const;
  const ranges = sourceRanges(bytes);
  const startByte = item.span && ranges.point(item.span.startLine, item.span.startCol);
  const endByte = item.span && ranges.point(item.span.endLine, item.span.endCol);
  if (!item.span || startByte == null || endByte == null || startByte >= endByte) return { reason: "RUST_MODULE_DECLARATION_SPAN_UNAVAILABLE" } as const;
  const fragment = utf8.decode(bytes.subarray(startByte, endByte));
  const token = crateDeclaration.exec(fragment);
  const offsets = token?.indices?.[1];
  if (!token || !offsets || rustIdentifierName(token[1]!) !== name) return { reason: "RUST_MODULE_DECLARATION_SYNTAX_UNSUPPORTED" } as const;
  const [start, end] = offsets;
  const prefix = fragment.slice(0, start).split("\n");
  const nameLine = item.span.startLine + prefix.length - 1;
  const nameColumn = Array.from(prefix.at(-1)!).length + (prefix.length === 1 ? item.span.startCol : 1);
  return { declaration: { spelling: token[1]!, name, span: { ...item.span, startByte, endByte },
    nameSpan: { startLine: nameLine, endLine: nameLine, startCol: nameColumn, endCol: nameColumn + end - start,
      startByte: startByte + Buffer.byteLength(fragment.slice(0, start)), endByte: startByte + Buffer.byteLength(fragment.slice(0, end)) } } } as const;
}

export function createRustModuleLayoutScorer(loaded: Awaited<ReturnType<typeof loadRustModuleLayoutModel>>, requestRef: string) {
  const modelSelections: {
    stepRef: string; stage: Stage; candidates: Action[]; vectors: { candidateRef: string; vector: number[]; missingMode: readonly EncoderMissingMode[] }[];
    rawScores: readonly { candidateRef: string; score: number }[]; selected: Action | null; reason: string | null;
  }[] = [];
  function choose(stage: Stage, options: Action[], status: LayoutState, hasDeclaration: boolean) {
    const stepRef = requestRef + ":step:" + modelSelections.length;
    const vectors = encodeRustModuleDecision(stage, options, status, hasDeclaration);
    const score = scoreTsJsSymbolGroup(vectors, loaded.tensors);
    const selected = options.find(action => action === score.selected?.candidateRef) ?? null;
    modelSelections.push({ stepRef, stage, candidates: options, vectors, rawScores: score.scores, selected, reason: score.reason });
    return { selected, stepRef, reason: score.reason };
  }
  return { choose, modelSelections };
}

export async function decideRustModuleRoles(crateRoot: string, name: string, scope: readonly string[], status: LayoutState,
  choose: ReturnType<typeof createRustModuleLayoutScorer>["choose"],
  inspect: (role: Role, file: string, stepRef: string) => Promise<RustModuleBlob>) {
  const base = posix.dirname(crateRoot);
  const paths = { flat: posix.join(base, name + ".rs"), directory: posix.join(base, name, "mod.rs") };
  for (const role of roles) status[role] = scope.includes(paths[role]) ? "unselected" : "denied";
  while (roles.some(role => status[role] === "unselected")) {
    const choices = roles.filter(role => status[role] === "unselected").map(role => "inspect_" + role as Action);
    const step = choose("inspection", [...choices, "DEFER"], status, true);
    if (step.selected !== "inspect_flat" && step.selected !== "inspect_directory") {
      return { stage: "layout_select", proposal: null, paths, valid: false, reason: step.reason ?? "RUST_MODULE_MODEL_DEFERRED" } as const;
    }
    const role = step.selected === "inspect_flat" ? "flat" : "directory";
    status[role] = (await inspect(role, paths[role], step.stepRef)).state;
  }
  const terminal = choose("terminal", ["unique_flat", "unique_directory", "absent", "conflict", "DEFER"], status, true);
  const { flat, directory } = status;
  const valid = terminal.selected === "unique_flat" && flat === "blob_observed" && directory === "missing"
    || terminal.selected === "unique_directory" && flat === "missing" && directory === "blob_observed"
    || terminal.selected === "absent" && flat === "missing" && directory === "missing"
    || terminal.selected === "conflict" && flat === "blob_observed" && directory === "blob_observed";
  const reason = valid ? null : terminal.reason ?? (terminal.selected === "DEFER" ? "RUST_MODULE_MODEL_DEFERRED" : "RUST_MODULE_PROPOSAL_UNVERIFIED");
  return { stage: "terminal", proposal: terminal.selected, paths, valid, reason } as const;
}

export async function runRustModuleLayout(request: Request, path: string | null, includeSource = false) {
  if (!path) return rejectRustModuleLayout(request, "MODEL_PACKAGE_REQUIRED", "model_load");
  const loaded = await loadRustModuleLayoutModel(path).catch((error: unknown) => {
    if (error instanceof UnifiedModelPackageError && (error.code === MODEL_NOT_FOUND || error.code === MODEL_INCOMPATIBLE)) return error;
    throw error;
  });
  if (loaded instanceof UnifiedModelPackageError) {
    return rejectRustModuleLayout(request, typeof loaded.detail.resource === "string" ? MODEL_INCOMPATIBLE : loaded.code, "model_load");
  }
  const { model } = loaded;
  const { choose, modelSelections } = createRustModuleLayoutScorer(loaded, randomUUID());
  const status = newRustModuleLayoutState();
  const operations: Operation[] = [];
  let tree: string | null = null;
  let rootBlob: string | null = null;
  let retainedRoot: string | null = null;
  const observations: { stepRef: string; role: Role | "root"; path: string; tree: string | null; state: RustModuleBlob["state"];
    blob: string | null; bytes: number | null; operations: readonly Operation[] }[] = [];
  let declaration: Extract<ReturnType<typeof readRustExternalModuleDeclaration>, { declaration: unknown }>["declaration"] | null = null;
  function finish(stoppedAt: string, reasonCode: string | null, proposal: Action | null = null, valid = false,
    paths?: Record<Role, string>) {
    return { schema, request, model, status: valid ? "achieved" : "incomplete", reasonCode,
      result: valid ? { layout: proposal, file: proposal === "unique_flat" ? paths?.flat : proposal === "unique_directory" ? paths?.directory : null,
        tree, rootBlob, declaration, roles: { ...status } } : null, modelSelections,
      trace: { tree, rootBlob, declaration, stoppedAt, proposal, roleStatus: status, observations,
        repositoryBinding: observations.length ? [] : operations,
        ...(retainedRoot === null ? {} : { retainedRoot: { blob: rootBlob, tree, file: request.crateRoot, text: retainedRoot } }) } };
  }

  const start = choose("root", ["observe_root", "DEFER"], status, false);
  if (start.selected !== "observe_root") return finish("root_select", start.reason ?? "RUST_MODULE_MODEL_DEFERRED");
  const view = await bindRustModuleGitTree(request.repository, request.revision, operations);
  if (view.reason) return finish("repository", view.reason);
  const inspectBlob = view.inspect;
  tree = view.tree;
  async function inspect(role: Role | "root", file: string, stepRef: string) {
    const blob = await inspectBlob(file);
    observations.push({ stepRef, role, path: file, tree, state: blob.state,
      blob: blob.blob ?? null, bytes: blob.size ?? null, operations: operations.splice(0) });
    return blob;
  }
  const root = await inspect("root", request.crateRoot, start.stepRef);
  if (root.state !== "blob_observed") return finish("root_read", "RUST_MODULE_ROOT_UNAVAILABLE");
  rootBlob = root.blob;
  const syntax = await observeRustModuleRoot(root.bytes, request.crateRoot);
  if ("reason" in syntax) return finish("declaration", syntax.reason!);
  const parsed = readRustExternalModuleDeclaration(root.bytes, syntax, rustIdentifierName(request.name));
  if ("reason" in parsed) return finish("declaration", parsed.reason!);
  declaration = parsed.declaration;
  if (includeSource) retainedRoot = root.bytes.toString("utf8");
  const layout = await decideRustModuleRoles(request.crateRoot, declaration.name, request.scope, status, choose, inspect);
  return finish(layout.stage, layout.reason, layout.proposal, layout.valid, layout.paths);
}
