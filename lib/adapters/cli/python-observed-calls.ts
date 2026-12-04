import {
  loadUnifiedModelPackageFromFile, MODEL_INCOMPATIBLE, PYTHON_CALL_ENCODER_VERSION, PYTHON_CALL_FROZEN_VERSION,
  PYTHON_CALL_MODEL_ID, PYTHON_CALL_TRAINED_VERSION, PYTHON_STATIC_ALIAS_TRAINED_VERSION, PYTHON_SYMBOL_CONTEXT_ORDER_REPLAY_VERSION,
  UnifiedModelPackageError,
} from "../../training/unified-model-package.js";
import {
  loadFeatureThresholdsFromFile, loadMissingModeTableFromFile, UNIFIED_FEATURE_THRESHOLDS_SCHEMA, UNIFIED_MISSING_MODE_SCHEMA,
} from "../../training/unified-thresholds.js";
import { observePythonCallBody } from "./python-call-body-observation.js";
import { capturePythonPhysicalRoot } from "./python-root-source.js";
import { loadPythonStaticAlias, runPythonStaticAlias } from "./python-static-alias-model.js";
import { loadPythonSymbolModel, runPythonSymbolModel } from "./python-symbol-model.js";
import {
  createPythonSourceSession, type ObservedPythonSource, type PythonOccurrenceRef, type PythonSourceSession,
} from "./python-symbol-observation.js";
import { normalizePythonQueryName } from "./python-symbol-verifier.js";
import { scoreTsJsSymbolGroup } from "./tsjs-symbol-candidate-evidence.js";

type Body = Awaited<ReturnType<typeof observePythonCallBody>>;
type Site = NonNullable<Body["site"]>;
type Request = {
  repo: string;
  files: string[];
  entryFile: string;
  entrySymbol: string;
  maxDepth: 1 | 2;
};
type Action =
  | { kind: "inspect_call"; site: Site }
  | { kind: "finish" }
  | { kind: "insufficient_evidence" };
type Candidate = { candidateRef: string; action: Action; vector: number[]; missingMode: [] };
type ProofLayout = Awaited<ReturnType<Awaited<ReturnType<typeof capturePythonPhysicalRoot>>["metadata"]>>;
type Edge = {
  caller: PythonOccurrenceRef;
  target: PythonOccurrenceRef;
  site: Site;
  depth: number;
  stageRef: string;
  layout?: { module: string; receipt: ProofLayout };
};

async function loadFrontier(path: string) {
  const loaded = await loadUnifiedModelPackageFromFile(path);
  const { modelId, version, encoderVersion, route, calibration, adoption, resources } = loaded.package;
  if (modelId !== PYTHON_CALL_MODEL_ID || encoderVersion !== PYTHON_CALL_ENCODER_VERSION
    || (version !== PYTHON_CALL_FROZEN_VERSION && version !== PYTHON_CALL_TRAINED_VERSION)
    || route.domain !== "python" || route.decisionKind !== "R" || calibration !== "uncalibrated" || adoption !== "not_applied"
    || resources.thresholdsSchema !== UNIFIED_FEATURE_THRESHOLDS_SCHEMA || resources.missingModeSchema !== UNIFIED_MISSING_MODE_SCHEMA) {
    throw new UnifiedModelPackageError(MODEL_INCOMPATIBLE, "expected the dedicated Python call frontier candidate");
  }
  const [thresholds] = await Promise.all([
    loadFeatureThresholdsFromFile(loaded.resolvedResources.thresholdsPath),
    loadMissingModeTableFromFile(loaded.resolvedResources.missingModeTablePath),
  ]).catch((error: unknown) => {
    throw new UnifiedModelPackageError(MODEL_INCOMPATIBLE, error instanceof Error ? error.message : "invalid call resources");
  });
  if (thresholds.route !== "python/R") throw new UnifiedModelPackageError(MODEL_INCOMPATIBLE, "call thresholds use another route");
  return { tensors: loaded.bind().tensors, model: { modelId, version, encoderVersion, route, packageRef: loaded.packagePath } };
}

function scopedStage(session: PythonSourceSession, files: readonly string[], stage: string): PythonSourceSession {
  const receipts = session.receipts.filter(row => files.includes(row.file));
  return { ...session, requestRef: JSON.stringify([session.requestRef, stage]), receipts, async read(file) {
    const index = receipts.findIndex(row => row.file === file && row.status === "unread");
    if (index < 0) throw new TypeError("call stage needs an unused scoped source grant");
    const receipt = await session.read(file);
    receipts[index] = receipt;
    return receipt;
  } };
}

const actionSlot = { inspect_call: 16, finish: 18, insufficient_evidence: 19 } as const;

export function publishPythonCallPrefix(edges: readonly Edge[], current: ReadonlySet<string>, coverage: PythonOccurrenceRef | null,
  currentLayouts: ReadonlySet<ProofLayout>) {
  const firstInvalid = edges.findIndex(edge => !current.has(edge.caller.receiptRef) || !current.has(edge.target.receiptRef)
    || (edge.layout !== undefined && !currentLayouts.has(edge.layout.receipt)));
  const prefix = firstInvalid < 0 ? edges : edges.slice(0, firstInvalid);
  return { edges: prefix, complete: firstInvalid < 0 && coverage !== null && current.has(coverage.receiptRef) };
}

export async function runPythonObservedCalls(request: Request, packages: { local: string; alias: string; frontier: string }) {
  const { repo, files, entryFile, entrySymbol, maxDepth } = request;
  const schema = "nnanything.nn-code.python-observed-calls.v1";
  const entryName = await normalizePythonQueryName(entrySymbol);
  const unavailable = (reasonCode: string, status: "incomplete" | "rejected", stoppedAt: string) => ({
    schema, status, reasonCode, edges: [], modelSelections: [], trace: { stoppedAt, reads: [] },
  });
  if (entryName === null || files.length < 1 || files.length > 3 || new Set(files).size !== files.length
    || !files.includes(entryFile) || files.some(file => !file.endsWith(".py") || /[\\/]/u.test(file))) {
    return unavailable("PYTHON_CALL_REQUEST_INVALID", "rejected", "request");
  }
  const [local, alias, frontier] = await Promise.all([
    loadPythonSymbolModel(packages.local), loadPythonStaticAlias(packages.alias), loadFrontier(packages.frontier),
  ]);
  if (local.model.version !== PYTHON_SYMBOL_CONTEXT_ORDER_REPLAY_VERSION || alias.model.version !== PYTHON_STATIC_ALIAS_TRAINED_VERSION) {
    throw new UnifiedModelPackageError(MODEL_INCOMPATIBLE, "call stages require the independently verified Python binder and alias packages");
  }
  let physicalRoot;
  let entryIdentity;
  try {
    physicalRoot = await capturePythonPhysicalRoot(repo);
    entryIdentity = await physicalRoot.admit(entryFile);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return unavailable(code ?? "PYTHON_CALL_ROOT_UNAVAILABLE", "incomplete", physicalRoot ? "entry_admission" : "root_capture");
  }

  const nameQuery = { kind: "name" as const, name: entryName };
  const session = await createPythonSourceSession({ repo, files, mode: "one", query: nameQuery },
    file => physicalRoot.read(file, file === entryFile ? entryIdentity : undefined));
  if (!session) return unavailable("PYTHON_CALL_REQUEST_INVALID", "rejected", "request");
  const localOptions = { loaded: local, requiredVersion: local.model.version, deferFreshness: true };
  const entryStage = await runPythonSymbolModel({ repo, files: [entryFile], mode: "one", query: nameQuery },
    packages.local, { ...localOptions, session: scopedStage(session, [entryFile], "entry") });
  const groups: Candidate[][] = [];
  const modelSelections: {
    groupIndex: number; selected: Action | null; scores: { candidateRef: string; score: number }[];
    candidateRef: string | null; scoreReason: string | null;
  }[] = [];
  const stages: { binder: Awaited<ReturnType<typeof runPythonSymbolModel>>;
    alias: Awaited<ReturnType<typeof runPythonStaticAlias>> | null; stageRef: string }[] = [];
  const bodies: { owner: PythonOccurrenceRef; body: Body }[] = [];
  const deferredGaps: NonNullable<Body["gap"]>[] = [];
  const verified: Edge[] = [];
  let reasonCode: string | null = null;
  let coverage: PythonOccurrenceRef | null = null;
  let entry = "declarations" in entryStage && entryStage.outcome === "witnessed_match" && entryStage.declarations.length === 1
    && entryStage.declarations[0]?.occurrence.kind === "function" ? entryStage.declarations[0] : null;
  const state = { backend: "python.call-frontier.unified-64", requestRef: session.requestRef,
    physicalRoot: physicalRoot.identity, entryIdentity, entryStage, stages, bodies, deferredGaps, reads: session.receipts };

  function select(kind: "inspect_call" | "finish" | "insufficient_evidence", site: Site | null, gap: boolean, limit: boolean) {
    const groupIndex = groups.length;
    const actions: Action[] = kind === "inspect_call" && site ? [{ kind, site }, { kind: "insufficient_evidence" }]
      : [kind === "finish" ? { kind } : { kind: "insufficient_evidence" }];
    const candidates = actions.map((action): Candidate => {
      const vector = new Array<number>(64).fill(0);
      vector[actionSlot[action.kind]] = 1;
      vector[20] = Number(site !== null);
      vector[21] = Number(gap);
      vector[22] = Number(verified.length !== 0);
      vector[23] = Number(site?.callee != null);
      vector[24] = Number(limit);
      vector[56] = Number(site?.supportedShape === true);
      return { candidateRef: JSON.stringify([session!.requestRef, groupIndex, action.kind]), action, vector, missingMode: [] };
    });
    groups.push(candidates);
    const scored = scoreTsJsSymbolGroup(candidates, frontier.tensors);
    const selected = scored.selected?.action ?? null;
    modelSelections.push({ groupIndex, selected, scores: scored.scores,
      candidateRef: scored.selected?.candidateRef ?? null, scoreReason: scored.reason });
    return selected;
  }

  function stop(reason: string, site: Site | null, limit = false) {
    reasonCode = reason;
    select("insufficient_evidence", site, reason !== "depth_limit", limit);
  }

  function source(ref: string) {
    return session!.receipts.find((row): row is ObservedPythonSource => row.status === "observed" && row.ref === ref);
  }

  async function observe(owner: PythonOccurrenceRef) {
    const body = await observePythonCallBody(owner.file, session!.retained.get(owner.receiptRef)!, owner.occurrence);
    bodies.push({ owner, body });
    return body;
  }

  if (entry === null) {
    reasonCode = entryStage.reasonCode ?? "CALL_ENTRY_UNCONFIRMED";
  } else {
    let owner = entry;
    let body: Body | null = null;
    try {
      body = await observe(owner);
      if (!body.declarationVerified || !body.signatureVerified) {
        stop("CALL_ENTRY_UNCONFIRMED", null);
        entry = null;
      }
      for (let depth = 0; entry !== null && depth <= maxDepth; depth++) {
        const limit = depth === maxDepth;
        const { site, gap } = body;
        if (!site) {
          const blocked = gap ?? deferredGaps.at(-1);
          if (blocked) stop(blocked.reason, blocked.site, limit);
          else if (select("finish", null, false, limit)?.kind === "finish") coverage = owner;
          else reasonCode = modelSelections.at(-1)?.scoreReason ?? "MODEL_INSUFFICIENT";
          break;
        }
        if (limit) {
          stop("depth_limit", site, true);
          break;
        }
        if (select("inspect_call", site, false, false)?.kind !== "inspect_call" || !site.callee) {
          reasonCode = modelSelections.at(-1)?.scoreReason ?? "MODEL_INSUFFICIENT";
          break;
        }
        const { line, codePointColumn: column } = site.callee.span.start;
        const query = { kind: "reference" as const, file: owner.file, line, column };
        const binderSession = scopedStage(session, [owner.file], `bind:${depth}`);
        const binder = await runPythonSymbolModel({ repo, files: [owner.file], mode: "one", query },
          packages.local, { ...localOptions, session: binderSession });
        if (!("declarations" in binder) || binder.outcome !== "binding_verified" || !binder.anchor
          || binder.anchor.occurrence.name !== site.callee.name
          || JSON.stringify(binder.anchor.occurrence.span) !== JSON.stringify(site.callee.span)) {
          stages.push({ binder, alias: null, stageRef: binderSession.requestRef });
          stop(binder.reasonCode ?? "CALL_BINDING_UNCONFIRMED", site);
          break;
        }

        let target = binder.declarations[0]!;
        let aliasStage = null;
        let targetLayout: Edge["layout"];
        const ownerSource = source(owner.receiptRef)!;
        if (target.occurrence.kind === "import") {
          const imp = ownerSource.facts.imports.find(row => row.occurrence === target.occurrence.id);
          const targetFile = imp ? `${imp.module}.py` : null;
          if (!targetFile || !files.includes(targetFile) || targetFile === owner.file) {
            stages.push({ binder, alias: null, stageRef: binderSession.requestRef });
            stop("ALIAS_TARGET_OUTSIDE_SCOPE", site);
            break;
          }
          const stageFiles = [owner.file, targetFile];
          const aliasSession = scopedStage(session, stageFiles, `alias:${depth}`);
          aliasStage = await runPythonStaticAlias({ repo, files: stageFiles, mode: "one", query }, packages.local, packages.alias,
            { root: physicalRoot, session: aliasSession, local: binder, loaded: alias });
          if (!("edge" in aliasStage) || !aliasStage.edge || !aliasStage.trace.metadata) {
            stages.push({ binder, alias: aliasStage, stageRef: aliasSession.requestRef });
            stop(aliasStage.reasonCode ?? "CALL_ALIAS_UNCONFIRMED", site);
            break;
          }
          const edge = aliasStage.edge;
          target = { file: edge.file, receiptRef: edge.evidenceRefs[1]!, occurrence: edge.target };
          targetLayout = { module: edge.module.name, receipt: aliasStage.trace.metadata };
        }
        stages.push({ binder, alias: aliasStage, stageRef: binderSession.requestRef });
        if (target.occurrence.kind !== "function" || target.occurrence.scope !== 0 || !source(target.receiptRef)) {
          stop("CALL_TARGET_UNCONFIRMED", site);
          break;
        }
        const next = await observe(target);
        if (!next.declarationVerified || !next.signatureVerified || next.positionalParameters !== site.positionalArguments) {
          stop(!next.declarationVerified ? "CALL_TARGET_UNCONFIRMED" : !next.signatureVerified
            ? "unsupported_target_signature" : "call_arguments_do_not_bind", site);
          break;
        }
        verified.push({ caller: owner, target, site, depth: depth + 1, stageRef: binderSession.requestRef,
          ...(targetLayout ? { layout: targetLayout } : {}) });
        if (gap) deferredGaps.push(gap);
        owner = target;
        body = next;
      }
    } catch (error) {
      if (!body) entry = null;
      reasonCode = (error as NodeJS.ErrnoException | undefined)?.code ?? "CALL_OBSERVATION_FAILED";
    }
  }

  const current = new Set<string>();
  const currentLayouts = new Set<ProofLayout>();
  let freshness: { current: string[]; layouts: string[]; reason: string | null } | null = null;
  if (entry) {
    const refs = new Set([entry.receiptRef, ...verified.flatMap(edge => [edge.caller.receiptRef, edge.target.receiptRef])]);
    if (coverage) refs.add(coverage.receiptRef);
    const layouts = verified.flatMap(edge => edge.layout ? [edge.layout] : []);
    try {
      const reread = await physicalRoot.recheckBatch([...refs].map(ref => source(ref)!.file), [...new Set(layouts.map(layout => layout.module))]);
      for (const ref of refs) {
        const original = source(ref)!;
        const latest = reread.files[original.file];
        if (latest && !("reason" in latest) && latest.physical.device === original.physical.device
          && latest.physical.inode === original.physical.inode && Buffer.from(latest.bytes, "base64").equals(session.retained.get(ref)!)) {
          current.add(ref);
        }
      }
      for (const layout of layouts) {
        if (JSON.stringify(reread.layouts[layout.module]) === JSON.stringify(layout.receipt)) currentLayouts.add(layout.receipt);
      }
      freshness = { current: [...current], layouts: layouts.filter(item => currentLayouts.has(item.receipt)).map(item => item.module),
        reason: current.size === refs.size && currentLayouts.size === layouts.length ? null : "CALL_EVIDENCE_NOT_CURRENT" };
    } catch (error) {
      freshness = { current: [], layouts: [], reason: (error as NodeJS.ErrnoException | undefined)?.code ?? "CALL_FRESHNESS_FAILED" };
    }
  }
  if (entry && !current.has(entry.receiptRef)) entry = null;
  const published = publishPythonCallPrefix(verified, entry ? current : new Set(), coverage, currentLayouts);
  return { schema, status: published.complete ? "achieved" : "incomplete",
    reasonCode: reasonCode ?? freshness?.reason ?? (published.complete ? null : "coverage_receipt_unavailable"),
    model: frontier.model, entry, edges: published.edges, groups, modelSelections,
    coverage: { complete: published.complete, finishedAt: published.complete ? coverage : null },
    trace: { ...state, freshness, stoppedAt: reasonCode ?? freshness?.reason ?? "finished" } };
}
