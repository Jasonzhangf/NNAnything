import {
  loadUnifiedModelPackageFromFile, MODEL_INCOMPATIBLE, PYTHON_STATIC_ALIAS_ENCODER_VERSION,
  PYTHON_STATIC_ALIAS_FROZEN_VERSION, PYTHON_STATIC_ALIAS_MODEL_ID, PYTHON_SYMBOL_CONTEXT_ORDER_REPLAY_VERSION,
  PYTHON_STATIC_ALIAS_CONTEXT_ENCODER_VERSION, PYTHON_STATIC_ALIAS_CONTEXT_FROZEN_VERSION, PYTHON_STATIC_ALIAS_CONTEXT_MODEL_ID,
  PYTHON_STATIC_ALIAS_TRAINED_VERSION,
  UnifiedModelPackageError,
} from "../../training/unified-model-package.js";
import {
  loadFeatureThresholdsFromFile, loadMissingModeTableFromFile, UNIFIED_FEATURE_THRESHOLDS_SCHEMA, UNIFIED_MISSING_MODE_SCHEMA,
} from "../../training/unified-thresholds.js";
import { scoreTsJsSymbolGroup } from "./tsjs-symbol-candidate-evidence.js";
import { capturePythonPhysicalRoot } from "./python-root-source.js";
import {
  createPythonSourceSession, type ObservedPythonSource, type PythonSourceSession, type PythonSymbolRequest,
} from "./python-symbol-observation.js";
import { runPythonSymbolModel } from "./python-symbol-model.js";
import type { PythonOccurrence, PythonSourceSpan } from "./python-source-facts.js";
import { verifyPythonStaticAlias } from "./python-static-alias-verifier.js";

type Action =
  | { kind: "read_module"; file: string }
  | { kind: "verify_target"; file: string; declaration: PythonOccurrence; receiptRef: string }
  | { kind: "insufficient_evidence" };

export async function loadPythonStaticAlias(packagePath: string) {
  const loaded = await loadUnifiedModelPackageFromFile(packagePath);
  const { modelId, version, encoderVersion, route, calibration, adoption, resources } = loaded.package;
  const base = modelId === PYTHON_STATIC_ALIAS_MODEL_ID && version === PYTHON_STATIC_ALIAS_FROZEN_VERSION
    && encoderVersion === PYTHON_STATIC_ALIAS_ENCODER_VERSION;
  const context = modelId === PYTHON_STATIC_ALIAS_CONTEXT_MODEL_ID
    && (version === PYTHON_STATIC_ALIAS_CONTEXT_FROZEN_VERSION || version === PYTHON_STATIC_ALIAS_TRAINED_VERSION)
    && encoderVersion === PYTHON_STATIC_ALIAS_CONTEXT_ENCODER_VERSION;
  if ((!base && !context) || route.domain !== "python" || route.decisionKind !== "R"
    || calibration !== "uncalibrated" || adoption !== "not_applied"
    || resources.thresholdsSchema !== UNIFIED_FEATURE_THRESHOLDS_SCHEMA || resources.missingModeSchema !== UNIFIED_MISSING_MODE_SCHEMA) {
    throw new UnifiedModelPackageError(MODEL_INCOMPATIBLE, "expected a compatible Python static alias package");
  }
  const { thresholdsPath, missingModeTablePath } = loaded.resolvedResources;
  try {
    const [thresholds] = await Promise.all([loadFeatureThresholdsFromFile(thresholdsPath), loadMissingModeTableFromFile(missingModeTablePath)]);
    if (thresholds.route !== "python/R") throw new TypeError("Python alias thresholds use another route");
  } catch (error) {
    throw new UnifiedModelPackageError(MODEL_INCOMPATIBLE,
      error instanceof Error ? error.message : "Python alias resources could not be loaded");
  }
  return { tensors: loaded.bind().tensors, model: { modelId, version, encoderVersion, route, packageRef: loaded.packagePath } };
}

function failureCode(error: unknown) {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === "string" ? code : "PYTHON_ALIAS_OBSERVATION_FAILED";
}

export async function runPythonStaticAlias(request: PythonSymbolRequest, localPackage: string, aliasPackage: string,
  stage?: {
    root: Awaited<ReturnType<typeof capturePythonPhysicalRoot>>;
    session: PythonSourceSession;
    local: Awaited<ReturnType<typeof runPythonSymbolModel>>;
    loaded: Awaited<ReturnType<typeof loadPythonStaticAlias>>;
  }) {
  const schema = "nnanything.nn-code.python-static-alias.v1";
  const traceBase = { backend: "python.static_alias_selector.unified-64" };
  if (request.query.kind !== "reference" || request.files.length !== 2 || new Set(request.files).size !== 2
    || !request.files.includes(request.query.file)
    || request.files.some(file => !file.endsWith(".py") || /[\\/]/u.test(file))) {
    return { schema, status: "rejected", reasonCode: "PYTHON_ALIAS_REQUEST_INVALID",
      trace: { ...traceBase, stoppedAt: "request" }, modelSelections: [] };
  }

  const { tensors, model } = stage?.loaded ?? await loadPythonStaticAlias(aliasPackage);
  let root;
  try {
    root = stage?.root ?? await capturePythonPhysicalRoot(request.repo);
  } catch (error) {
    return { schema, status: "incomplete", reasonCode: failureCode(error), model, modelSelections: [],
      trace: { ...traceBase, stoppedAt: "root_capture" } };
  }
  const session = stage?.session ?? await createPythonSourceSession(request, root.read);
  if (!session) return { schema, status: "rejected", reasonCode: "PYTHON_ALIAS_REQUEST_INVALID",
    trace: { ...traceBase, stoppedAt: "request" }, modelSelections: [] };

  const local = stage?.local ?? await runPythonSymbolModel(request, localPackage,
    { session, requiredVersion: PYTHON_SYMBOL_CONTEXT_ORDER_REPLAY_VERSION });
  const groups: { candidateRef: string; action: Action; vector: number[]; missingMode: [] }[][] = [];
  const modelSelections: { groupIndex: number; scores: { candidateRef: string; score: number }[];
    selected: Action | null; candidateRef: string | null }[] = [];
  const freshChecks: Awaited<ReturnType<typeof session.freshness>>[] = [];
  let metadata: Awaited<ReturnType<typeof root.metadata>> | null = null;
  let metadataFreshness: { status: "current" | "changed" | "unavailable"; detail?: unknown } | null = null;
  let importerProof: { accepted: boolean; reason: string | null } | null = null;
  let proof: { accepted: boolean; reason: string | null } | null = null;
  let localBinding: { file: string; receiptRef: string; occurrence: PythonOccurrence } | null = null;
  let published: { target: PythonOccurrence; file: string; evidenceRefs: string[];
    module: { name: string; spelling: string; span: PythonSourceSpan };
    imported: { name: string; spelling: string; span: PythonSourceSpan } } | null = null;
  let stop = "LOCAL_BINDING_UNCONFIRMED";

  function select(actions: readonly Action[], source?: ObservedPythonSource) {
    const context = model.encoderVersion === PYTHON_STATIC_ALIAS_CONTEXT_ENCODER_VERSION;
    const group = actions.map((action, index) => {
      const vector = new Array<number>(64).fill(0);
      vector[action.kind === "read_module" ? 16 : action.kind === "verify_target" ? 17 : 19] = 1;
      vector[20] = Number(source === undefined);
      vector[22] = 1;
      vector[23] = Number(source !== undefined);
      if (context && source) vector[45] = Number(!source.facts.ordinaryModuleShape);
      if (action.kind === "verify_target" && source !== undefined) {
        const { declaration } = action;
        vector[40] = Number(declaration.scope === 0);
        vector[41] = Number(declaration.kind === "function");
        vector[42] = Number(declaration.kind === "class");
        vector[43] = Number(source.facts.occurrences.some(row => row.id !== declaration.id && row.scope === declaration.scope
          && row.name === declaration.name && row.kind !== "read" && row.kind !== "delete"));
        if (context) {
          vector[44] = Number(!declaration.ordinaryDeclarationShape);
          vector[46] = Number(source.facts.occurrences.some(row => row.scope === declaration.scope
            && row.name === declaration.name && row.kind === "delete"));
        }
      }
      return { action, vector, candidateRef: JSON.stringify([session!.requestRef, "alias", groups.length, index]), missingMode: [] as [] };
    });
    const groupIndex = groups.push(group) - 1;
    const scored = scoreTsJsSymbolGroup(group, tensors);
    modelSelections.push({ groupIndex, scores: scored.scores, selected: scored.selected?.action ?? null,
      candidateRef: scored.selected?.candidateRef ?? null });
    stop = scored.reason ?? "INSUFFICIENT_ALIAS_EVIDENCE";
    return scored.selected?.action;
  }

  const report = () => ({
    schema, status: published ? "achieved" : "incomplete", reasonCode: published ? null : stop,
    query: request.query, model, groups, modelSelections, localBinding, edge: published,
    layout: { relativeRoot: ".", physicalIdentity: root.identity, resolution: "declared_source_root" },
    trace: { ...traceBase, requestRef: session.requestRef, localStage: local,
      reads: session.receipts, metadata, metadataFreshness, importerProof, proof,
      freshness: freshChecks, stoppedAt: published ? "ALIAS_VERIFIED" : stop },
  });

  if (!("declarations" in local) || local.outcome !== "binding_verified" || !local.anchor) {
    stop = local.reasonCode ?? stop;
    return report();
  }
  const binder = local.declarations[0]!;
  const importer = session.receipts.find(row => row.status === "observed" && row.ref === binder.receiptRef) as ObservedPythonSource;
  const imported = importer.facts.imports.find(row => row.occurrence === binder.occurrence.id);
  async function finishIncomplete(reason: string) {
    stop = reason;
    if (stage) return report();
    const fresh = await session!.freshness(importer);
    freshChecks.push(fresh);
    if (fresh.status === "current") localBinding = binder;
    return report();
  }
  if (binder.occurrence.kind !== "import" || !imported?.fromImport || !imported.directModule || imported.level !== 0
    || imported.aliasCount !== 1 || imported.importedName === "*" || !/^[_\p{ID_Start}][_\p{ID_Continue}]*$/u.test(imported.module)) {
    return finishIncomplete("STATIC_IMPORT_FORM_UNADMITTED");
  }
  try {
    importerProof = await verifyPythonStaticAlias({
      phase: "importer", importer: { file: importer.file, source: session.retained.get(importer.ref)! },
      import: imported, anchor: local.anchor.occurrence, binder: binder.occurrence,
    });
  } catch {
    importerProof = { accepted: false, reason: "ALIAS_PROOF_UNAVAILABLE" };
  }
  if (!importerProof.accepted) return finishIncomplete(importerProof.reason ?? "LOCAL_IMPORT_UNCONFIRMED");

  const file = `${imported.module}.py`;
  if (file === importer.file || !request.files.includes(file)) return finishIncomplete("ALIAS_TARGET_OUTSIDE_SCOPE");
  if (stage && session.receipts.some(row => row.file === file && row.status !== "unread")) {
    return finishIncomplete("CACHED_ALIAS_TRANSITION_UNADMITTED");
  }
  try {
    metadata = await root.metadata(imported.module);
  } catch (error) {
    return finishIncomplete(failureCode(error));
  }
  if (metadata.observations.some(row => row.status !== "absent")) return finishIncomplete("ALIAS_MODULE_PATH_COMPETING");
  const next = select([{ kind: "read_module", file }, { kind: "insufficient_evidence" }]);
  if (next?.kind !== "read_module") return finishIncomplete(stop);
  const observed = await session.read(next.file);
  if (observed.status !== "observed") {
    return finishIncomplete(observed.status === "unread" ? "ALIAS_TARGET_UNREAD" : observed.reason);
  }
  if (observed.physical.device === importer.physical.device && observed.physical.inode === importer.physical.inode) {
    return finishIncomplete("ALIAS_SOURCES_SAME_PHYSICAL_FILE");
  }

  const proposals: Action[] = observed.facts.occurrences.filter(item => item.name === imported.importedName
    && (item.kind === "function" || item.kind === "class")
    && (item.scope === 0 || observed.facts.scopes[item.scope]?.kind === "function"))
    .map(declaration => ({ kind: "verify_target", file, declaration, receiptRef: observed.ref }));
  const selected = select([...proposals, { kind: "insufficient_evidence" }], observed);
  if (selected?.kind !== "verify_target") return finishIncomplete(stop);
  try {
    proof = await verifyPythonStaticAlias({
      phase: "target", target: { file, source: session.retained.get(observed.ref)! }, import: imported,
      candidate: selected.declaration,
    });
  } catch {
    proof = { accepted: false, reason: "ALIAS_PROOF_UNAVAILABLE" };
  }
  if (!proof.accepted) return finishIncomplete(proof.reason ?? "ALIAS_TARGET_UNCONFIRMED");

  const verifiedTarget = {
    target: selected.declaration, file, evidenceRefs: [importer.ref, observed.ref],
    module: { name: imported.module, spelling: imported.moduleSpelling, span: imported.moduleSpan },
    imported: { name: imported.importedName, spelling: imported.importedSpelling, span: imported.importedSpan },
  };
  if (stage) {
    localBinding = binder;
    published = verifiedTarget;
    return report();
  }
  try {
    const current = await root.recheck([importer.file, observed.file], imported.module);
    for (const previous of [importer, observed]) {
      const next = current.files[previous.file]!;
      const receiptRef = previous.ref;
      if ("reason" in next) {
        freshChecks.push({ file: previous.file, receiptRef, status: "unavailable", reason: next.reason });
      } else {
        const { device, inode } = previous.physical;
        const unchanged = next.physical.device === device && next.physical.inode === inode
          && Buffer.from(next.bytes, "base64").equals(session.retained.get(receiptRef)!);
        freshChecks.push({ file: previous.file, receiptRef, status: unchanged ? "current" : "stale", physical: next.physical });
      }
    }
    const latest = current.metadata;
    metadataFreshness = {
      status: JSON.stringify(metadata) === JSON.stringify(latest) ? "current" : "changed", detail: latest,
    };
  } catch (error) {
    metadataFreshness = { status: "unavailable", detail: failureCode(error) };
  }
  if (freshChecks[0]?.status === "current") localBinding = binder;
  if (freshChecks[0]?.status !== "current" || freshChecks[1]?.status !== "current" || metadataFreshness.status !== "current") {
    stop = "ALIAS_EVIDENCE_NOT_CURRENT";
  } else {
    published = verifiedTarget;
  }
  return report();
}
