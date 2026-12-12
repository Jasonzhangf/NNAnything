import { randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isPlainTsJsImplementationName, isTypeScriptSourceName, spanKey } from "../../filters/tsjs-symbol-table-policy.js";
import { encodeNamedDeclarationAction } from "../../training/tsjs-named-declaration-encoder.js";
import { loadTsJsSymbolSelector, scoreTsJsSymbolGroup } from "./tsjs-symbol-candidate-evidence.js";
import { enumerateTsJsSourceScope, observeTsJsSymbolEvidenceFile } from "./tsjs-symbol-table-adapter.js";
import { namedDeclarationSyntaxDiagnostics, verifyRetainedNamedDeclarations } from "./tsjs-named-declaration-verifier.js";
import { runLocalNamedReferences } from "./tsjs-local-named-references.js";
import { runNamedReexportReferences } from "./tsjs-named-reexport.js";
import { captureTsJsRelationConfiguration, checkTsJsRelationConfiguration } from "./tsjs-code-index.js";

const entryLimit = 128;
const pageLimit = 2;
const sourceByteLimit = 1024 * 1024;
const declarationsPerSource = 128;

async function sourceRevision(file: string) {
  const row = await lstat(file, { bigint: true }).catch(() => null);
  return row?.isFile() ? [row.dev, row.ino, row.size, row.mtimeNs, row.ctimeNs] : null;
}

type NameEvidenceRequest = {
  readonly repo: string;
  readonly scope: string;
  readonly name: string;
  readonly language: "ts" | "js" | "tsjs";
  readonly mode: "one" | "all";
  readonly readFiles: readonly string[];
  readonly verifyFiles: readonly string[];
  readonly packagePath?: string;
  readonly includeReferences?: boolean;
  readonly explicitSources?: readonly string[];
  readonly metadataFiles?: readonly string[];
};

type ObservedFile = Extract<Awaited<ReturnType<typeof observeTsJsSymbolEvidenceFile>>, { status: "observed" }>;
type Declaration = NonNullable<ObservedFile["lexicalIndex"]["namedDeclarations"]>[number];
type Obligation = Declaration & { file: string; receiptRef: string; ref: string };
type Action =
  | { kind: "read_next_page"; file: string }
  | { kind: "verify_declarations"; receiptRef: string; ref: readonly string[] }
  | { kind: "finish"; outcome: "witnessed_match" | "scope_exhausted_no_match" }
  | { kind: "insufficient_evidence" };
type CandidateGroup = {
  evidenceRefs: string[];
  candidates: { candidateRef: string; action: Action; vector: number[]; missingMode: readonly never[] }[];
};
type Origin = "bound_file" | "explicit_probe" | "model";
type ReadReceipt =
  | { file: string; ref: string; origin: Origin; status: "read"; bytes: number }
  | { file: string; ref: string; origin: Origin; status: "failed"; reason: unknown };

/** Execute a named query or collect the same observations for training. */
export async function observeTsJsNamedDeclarationEvidence(request: NameEvidenceRequest) {
  const { repo, scope, name, language, readFiles, verifyFiles, includeReferences = false, explicitSources, metadataFiles = [] } = request;
  const mode = includeReferences ? "all" : request.mode;
  const requestRef = randomUUID();
  const scopeReceiptRef = JSON.stringify([requestRef, "scope", scope]);
  const loaded = request.packagePath === undefined ? null
    : await loadTsJsSymbolSelector(request.packagePath, explicitSources === undefined ? "name" : "reexport");
  const requiresFileScope = loaded !== null && includeReferences && explicitSources === undefined;
  const sourceScopes = explicitSources ?? [scope];
  const pageGrant = explicitSources === undefined ? pageLimit : 4;
  const scopeObservation = explicitSources === undefined ? await enumerateTsJsSourceScope(repo, scope, requiresFileScope ? 0 : entryLimit)
    : { kind: "explicit_files" as const, files: [...explicitSources].sort(), complete: true, entriesVisited: explicitSources.length };
  const files = scopeObservation.files.filter(file => language === "tsjs"
    || (language === "ts") === isTypeScriptSourceName(file));
  const obligations: Obligation[] = [];
  const reads: ReadReceipt[] = [];
  const sourceSnapshots = new Map<string, string>();
  const referenceSources = new Map<string, ObservedFile>();
  const checkedRefs = new Set<string>();
  const verifiedRefs = new Set<string>();
  const verifications: { file: string; sourceReceiptRef: string; obligations: readonly string[];
    results: ReturnType<typeof verifyRetainedNamedDeclarations> }[] = [];
  const groups: CandidateGroup[] = [];
  const modelSelections: {
    groupIndex: number; scores: { candidateRef: string; score: number }[]; selected: Action | null; candidateRef: string | null;
  }[] = [];
  const freshness: { receiptRef: string; file: string; status: "current" | "changed" | "unavailable" }[] = [];
  const gaps = scopeObservation.complete || requiresFileScope ? [] : ["scope_entry_limit_reached"];
  let scopeFreshness: "current" | "changed" | "unavailable" | null = null;

  function scopeReadsComplete() {
    return gaps.length === 0 && reads.length === files.length
      && reads.every(receipt => receipt.status === "read") && checkedRefs.size === obligations.length;
  }
  function finishOutcome() {
    if (mode === "one" && verifiedRefs.size > 0) return "witnessed_match" as const;
    if (!scopeReadsComplete()) return null;
    return verifiedRefs.size > 0 ? "witnessed_match" as const : "scope_exhausted_no_match" as const;
  }

  function candidates(): CandidateGroup {
    const next = files[reads.length];
    const canRead = next !== undefined && reads.length < pageGrant;
    const pending = obligations.filter(obligation => !checkedRefs.has(obligation.ref));
    const actions: Action[] = [];
    if (canRead) actions.push({ kind: "read_next_page", file: next });
    const receiptRef = pending[0]?.receiptRef;
    if (receiptRef !== undefined) {
      actions.push({ kind: "verify_declarations", receiptRef,
        ref: pending.filter(obligation => obligation.receiptRef === receiptRef).map(obligation => obligation.ref) });
    }
    const outcome = finishOutcome();
    if (outcome !== null) actions.push({ kind: "finish", outcome });
    if (actions.length === 0) actions.push({ kind: "insufficient_evidence" });
    return {
      evidenceRefs: [scopeReceiptRef, ...reads.map(receipt => receipt.ref)],
      candidates: actions.map((action, index) => {
        const vector = encodeNamedDeclarationAction(action.kind, {
          remaining: next !== undefined, incomplete: gaps.length !== 0 || (next !== undefined && !canRead),
          pending: pending.length !== 0, witnessed: verifiedRefs.size !== 0, one: mode === "one",
        });
        return { candidateRef: JSON.stringify([requestRef, groups.length, index]), action, vector, missingMode: [] };
      }),
    };
  }

  async function read(file: string, origin: ReadReceipt["origin"]) {
    const ref = JSON.stringify([requestRef, "source", reads.length, file]);
    let sourceText: string | undefined;
    const observed = await observeTsJsSymbolEvidenceFile({ repo, scope: sourceScopes, file, declarationName: name,
      referenceCensus: includeReferences && explicitSources === undefined, maxBytes: sourceByteLimit,
      receiveSource(text) { sourceText = text; } });
    if (observed.status !== "observed" || observed.parseErrors.length > 0) {
      reads.push({ file, ref, origin, status: "failed",
        reason: observed.status === "observed" ? observed.parseErrors : observed.reason });
      gaps.push("named_source_unavailable");
      return;
    }
    if (sourceText === undefined) throw new TypeError("observed declaration source has no retained bytes");
    const diagnostics = namedDeclarationSyntaxDiagnostics(resolve(repo, file), sourceText);
    if (diagnostics.length !== 0) {
      reads.push({ file, ref, origin, status: "failed", reason: diagnostics });
      gaps.push("named_source_unavailable");
      return;
    }
    sourceSnapshots.set(ref, sourceText);
    if (includeReferences) referenceSources.set(ref, observed);
    reads.push({ file, ref, origin, status: "read", bytes: observed.sourceBytes! });
    const declarations = observed.lexicalIndex.namedDeclarations ?? [];
    if (declarations.length > declarationsPerSource) gaps.push("named_declaration_limit_reached");
    for (const declaration of declarations.slice(0, declarationsPerSource)) {
      obligations.push({ ...declaration, file, receiptRef: ref,
        ref: JSON.stringify([file, spanKey(declaration.nameSpan), declaration.kind]) });
    }
  }

  function verify(receipt: ReadReceipt, claims: readonly Obligation[]) {
    const sourceText = sourceSnapshots.get(receipt.ref);
    if (sourceText === undefined || claims.length === 0) return false;
    const results = verifyRetainedNamedDeclarations(resolve(repo, receipt.file), sourceText, claims);
    verifications.push({ file: receipt.file, sourceReceiptRef: receipt.ref, obligations: claims.map(claim => claim.ref), results });
    for (const [index, proof] of results.entries()) {
      const ref = claims[index]!.ref;
      checkedRefs.add(ref);
      if (proof.accepted) verifiedRefs.add(ref);
    }
    if (results.some(proof => !proof.accepted)) gaps.push("named_declaration_unconfirmed");
    return true;
  }

  const result = (status: "observed" | "rejected" | "incomplete" | "achieved", reason: string | null,
    outcome: ReturnType<typeof finishOutcome> = null) => ({
    schema: loaded === null ? "nnanything.nn-code.named-declaration-evidence.v1" : "nnanything.nn-code.model-named-declarations.v2",
    status,
    reason, request: { name, scope: explicitSources ?? scope, language, mode }, scopes: scopeObservation,
    trace: { backend: loaded === null ? "tsjs.named_declaration_evidence" : "tsjs.named_declaration_selector.unified-64",
      requestRef, scopeReceiptRef, reads, verifications, modelSelections,
      ...(loaded === null ? {} : { freshness, scopeFreshness, stoppedAt: reason ?? "finish" }) },
    ...(loaded === null ? {} : { model: loaded.model, outcome, declarations: obligations.filter(claim => verifiedRefs.has(claim.ref)),
      coverage: outcome !== null && scopeFreshness === "current" && scopeReadsComplete() ? "complete" : "partial" }),
    obligations, groups, gaps,
    remainingFiles: files.slice(reads.length),
    grants: { entries: entryLimit, pages: pageGrant, filesPerPage: 1, bytesPerFile: sourceByteLimit, declarationsPerSource },
  });

  if (loaded !== null) {
    if (requiresFileScope) {
      if (scopeObservation.kind !== "file") return result("rejected", "REFERENCE_SCOPE_REQUIRES_SINGLE_FILE");
      if (!isPlainTsJsImplementationName(scope)) return result("rejected", "REFERENCE_SOURCE_EXTENSION_UNSUPPORTED");
    }
    const compilerScopes = [...sourceScopes, ...metadataFiles];
    const metadata = { texts: new Map<string, string>(), presence: new Map<string, boolean>() };
    let metadataFailure: string | null = null;
    for (const file of explicitSources ?? []) {
      metadataFailure ??= captureTsJsRelationConfiguration(repo, compilerScopes, file, metadata);
    }
    let outcome: ReturnType<typeof finishOutcome> = null;
    let reason: string | null = null;
    for (;;) {
      const group = candidates();
      groups.push(group);
      const { scores, selected, reason: selectionReason } = scoreTsJsSymbolGroup(group.candidates, loaded.tensors);
      modelSelections.push({ groupIndex: groups.length - 1, scores, selected: selected?.action ?? null,
        candidateRef: selected?.candidateRef ?? null });
      const action = selected?.action;
      if (action === undefined || action.kind === "insufficient_evidence") {
        reason = selectionReason ?? "NAMED_DECLARATION_EVIDENCE_INCOMPLETE";
        break;
      }
      if (action.kind === "finish") {
        outcome = finishOutcome();
        if (outcome !== action.outcome) {
          outcome = null;
          reason = "NAMED_DECLARATION_COMPLETION_UNCONFIRMED";
        }
        break;
      }
      if (action.kind === "read_next_page") await read(action.file, "model");
      else {
        const receipt = reads.find(read => read.ref === action.receiptRef);
        const claims = obligations.filter(claim => claim.receiptRef === action.receiptRef && action.ref.includes(claim.ref));
        if (receipt === undefined || !verify(receipt, claims)) {
          reason = "VERIFY_DECLARATIONS_WITHOUT_RETAINED_SOURCE";
          break;
        }
      }
    }
    const sourceReceipt = reads[0];
    const referenceText = sourceReceipt === undefined ? undefined : sourceSnapshots.get(sourceReceipt.ref);
    const referenceSource = sourceReceipt === undefined ? undefined : referenceSources.get(sourceReceipt.ref);
    const reference = includeReferences && explicitSources === undefined && outcome !== null && sourceReceipt !== undefined
      && referenceText !== undefined && referenceSource !== undefined
      ? runLocalNamedReferences({ repo, file: sourceReceipt.file, name, mode: request.mode, receiptRef: sourceReceipt.ref,
        text: referenceText, source: referenceSource, declarations: obligations.filter(claim => verifiedRefs.has(claim.ref)),
        tensors: loaded.tensors }) : null;
    const claimsScopeClosure = outcome !== null && scopeReadsComplete();
    const reexport = explicitSources !== undefined
      && (claimsScopeClosure || (request.mode === "one" && verifiedRefs.size > 0))
      ? runNamedReexportReferences({ repo, scopes: compilerScopes, name, mode: request.mode,
        texts: new Map(reads.flatMap(read => {
          const text = sourceSnapshots.get(read.ref);
          return text === undefined ? [] : [[read.file, text] as const];
        })),
        receipts: new Map(reads.map(read => [read.file, read.ref])),
        declarations: obligations.filter(claim => verifiedRefs.has(claim.ref)),
        metadata, metadataFailure, tensors: loaded.tensors, sourceCoverageComplete: claimsScopeClosure }) : null;
    const revisionChecks: { file: string; initial: NonNullable<Awaited<ReturnType<typeof sourceRevision>>>;
      observation: (typeof freshness)[number] }[] = [];
    function invalidate(receiptRef: string) {
      if (!gaps.includes("named_source_snapshot_unconfirmed")) gaps.push("named_source_snapshot_unconfirmed");
      for (const claim of obligations) if (claim.receiptRef === receiptRef) verifiedRefs.delete(claim.ref);
    }
    for (const receipt of reads) {
      if (receipt.status !== "read" || (!claimsScopeClosure && reexport === null
        && !obligations.some(claim => claim.receiptRef === receipt.ref && verifiedRefs.has(claim.ref)))) continue;
      let currentText: string | undefined;
      const absolute = resolve(repo, receipt.file);
      const revision = await sourceRevision(absolute);
      await observeTsJsSymbolEvidenceFile({ repo, scope: sourceScopes, file: receipt.file, maxBytes: sourceByteLimit,
        receiveSource(text) { currentText = text; } });
      const status = currentText === undefined || revision === null ? "unavailable"
        : currentText === sourceSnapshots.get(receipt.ref) ? "current" : "changed";
      const observation: (typeof freshness)[number] = { receiptRef: receipt.ref, file: receipt.file, status };
      freshness.push(observation);
      if (status === "current" && revision !== null) revisionChecks.push({ file: absolute, initial: revision, observation });
      else invalidate(receipt.ref);
    }
    if (claimsScopeClosure) {
      const current = explicitSources === undefined
        ? await enumerateTsJsSourceScope(repo, scope, entryLimit).catch(() => null) : scopeObservation;
      scopeFreshness = current === null ? "unavailable" : isDeepStrictEqual(current, scopeObservation) ? "current" : "changed";
      if (scopeFreshness !== "current") gaps.push("named_scope_changed");
    }
    const aliasConfigurationIssue = explicitSources === undefined ? null
      : metadataFailure ?? checkTsJsRelationConfiguration(repo, compilerScopes, metadata);
    if (aliasConfigurationIssue !== null) gaps.push("alias_configuration_unconfirmed");
    // The revision checks share a point after every content read and the final
    // scope enumeration, including when an earlier file changed during a later read.
    for (const { file, initial, observation } of revisionChecks) {
      const current = await sourceRevision(file);
      if (!isDeepStrictEqual(initial, current)) {
        observation.status = current === null ? "unavailable" : "changed";
        invalidate(observation.receiptRef);
      }
    }
    if (outcome !== null && outcome !== finishOutcome()) {
      outcome = null;
      reason = "NAMED_DECLARATION_COMPLETION_UNCONFIRMED";
    }
    if (reads.length === pageGrant && files.length > reads.length) gaps.push("source_page_limit_reached");
    const report = result(outcome === null ? "incomplete" : "achieved", reason, outcome);
    if (!includeReferences) return report;
    const referencePhase = reexport ?? reference;
    const referenceSourceCurrent = reexport === null ? outcome !== null
      : aliasConfigurationIssue === null && freshness.every(item => item.status === "current");
    const referenceOutcome = referenceSourceCurrent ? referencePhase?.outcome ?? null : null;
    const stopReason = referenceOutcome !== null ? null
      : reason ?? referencePhase?.reason ?? "REFERENCE_SOURCE_UNCONFIRMED";
    return { ...report, schema: "nnanything.nn-code.model-named-references.v1",
      status: referenceOutcome === null ? "incomplete" : "achieved", outcome: referenceOutcome, reason: stopReason,
      request: { ...report.request, mode: request.mode, includeReferences },
      coverage: referenceSourceCurrent && referencePhase?.coverage.complete === true ? "complete" : "partial",
      references: referenceSourceCurrent ? referencePhase?.references ?? [] : [],
      trace: { ...report.trace, stoppedAt: stopReason ?? "finish", referencePhase,
        ...(explicitSources === undefined ? {} : { aliasConfigurationIssue,
          metadata: [...metadata.presence].map(([file, present]) => ({ file, present, read: metadata.texts.has(file) })) }) } };
  }

  if (scopeObservation.kind === "file" && files[0] !== undefined) await read(files[0], "bound_file");
  groups.push(candidates());
  for (const file of readFiles) {
    if (reads.length >= pageLimit || file !== files[reads.length]) return result("rejected", "READ_PAGE_OUTSIDE_CURRENT_GRANT");
    await read(file, "explicit_probe");
    groups.push(candidates());
  }
  for (const file of verifyFiles) {
    const receipt = reads.find(read => read.file === file && read.status === "read");
    const claims = obligations.filter(obligation => obligation.receiptRef === receipt?.ref && !checkedRefs.has(obligation.ref));
    if (receipt === undefined || !verify(receipt, claims)) return result("rejected", "VERIFY_DECLARATIONS_WITHOUT_RETAINED_SOURCE");
    groups.push(candidates());
  }
  if (reads.length === pageLimit && files.length > reads.length) gaps.push("source_page_limit_reached");
  return result("observed", null);
}
