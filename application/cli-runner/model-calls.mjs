import { randomUUID } from "node:crypto";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import { runTsJsObservedCallGraph } from "../../dist/adapters/tsjs-observed-call-graph.js";
import {
  observeTsJsCallGraphAnchor, observeTsJsCallGraphScope, resolveLexicalModuleSpecifier,
} from "../../dist/adapters/cli/tsjs-symbol-table-adapter.js";
import {
  observeTsJsStepwiseRequest, readStepwiseEpisodeRecords, successfulProducerFiles,
} from "../../dist/training/unified-student-converter.js";
import { relationStepContext } from "../../dist/training/unified-step-context-builder.js";
import { repoRelative } from "../../dist/adapters/cli/source-path.js";
import { checkTsJsRelationConfiguration, observeTsJsWorkspaceExport } from "../../dist/adapters/cli/tsjs-code-index.js";
import { isTypeScriptSourceName } from "../../dist/filters/tsjs-symbol-table-policy.js";

const options = new Set([
  "--repo", "--scope", "--language", "--entry-file", "--entry-symbol", "--max-depth", "--result-mode",
  "--anchor-file", "--anchor-line", "--anchor-column", "--read-file",
  "--model-package", "--compact", "--no-log", "--no-model", "--full",
]);

function bodyCoverageGaps(cursor, evidence) {
  const receipts = new Map(evidence.filter(item => item.validity === "valid" && item.payload.kind === "coverage")
    .map(item => [item.id, item]));
  return (cursor?.ledgers.expansions ?? []).flatMap(expansion => {
    const observation = receipts.get(expansion.receiptRefs[0]);
    if (observation === undefined) return [];
    const { proof, sites } = observation.payload;
    const admitted = new Set(sites.map(site => site.callSiteRelationRef));
    const unsupported = new Set(proof.unsupported);
    const missing = new Set([...unsupported, ...proof.callSiteRefs.filter(ref => !admitted.has(ref))]);
    return [...missing].map(observationRef => ({
      gapRef: `${expansion.expansionRef}:coverage:${observationRef}`,
      kind: unsupported.has(observationRef) ? "unsupported" : "not_observed",
      ownerRef: expansion.expansionRef, observationRef, declarationRef: expansion.declarationRef,
      reachedDepth: expansion.reachedDepth, stateRef: observation.stateRef, receiptRef: observation.id,
    }));
  });
}

export async function callsWithModel(repo, scopes, args, continuity) {
  const trace = { backend: "tsjs.calls.unified-64", stoppedAt: "request", scopes, observations: [], selections: [] };
  let sequence = 0;
  const base = { schema: "nnanything.nn-code.model-calls.v1", trace };
  const reject = (reasonCode, message) => ({ ...base, status: "rejected", reasonCode, message });
  const packagePath = args.one("--model-package");
  if (!packagePath || args.has("--no-model")) return reject("MODEL_PACKAGE_REQUIRED", "provide a fitted TS/JS relation model");
  const unsupported = args.keys().find(flag => !options.has(flag));
  if (unsupported) return reject("MODEL_CALLS_OPTION_UNSUPPORTED", `unsupported model calls option ${unsupported}`);
  const positionOptions = ["--anchor-file", "--anchor-line", "--anchor-column"];
  const positional = positionOptions.some(flag => args.has(flag));
  const line = Number(args.one("--anchor-line"));
  const column = Number(args.one("--anchor-column"));
  if (positional && (args.has("--entry-file") || args.has("--entry-symbol")
    || positionOptions.some(flag => args.many(flag).length !== 1)
    || ![line, column].every(value => Number.isSafeInteger(value) && value > 0))) {
    return reject("MODEL_CALL_ANCHOR_REQUEST_INVALID", "provide exactly one file, line and column or an entry file and symbol");
  }
  const rawEntry = args.one(positional ? "--anchor-file" : "--entry-file");
  if (positional) trace.requestedAnchor = { file: rawEntry, line, column };
  const entryFile = rawEntry && repoRelative(repo, resolve(repo, rawEntry));
  const entrySymbol = args.one("--entry-symbol");
  const outcome = args.one("--result-mode") ?? "all";
  const rawDepth = args.one("--max-depth") ?? "1";
  const maxDepth = /^\d+$/.test(rawDepth) && Number.isSafeInteger(Number(rawDepth)) ? Number(rawDepth) : null;
  const language = args.one("--language")?.toLowerCase();
  if (!entryFile || isAbsolute(rawEntry) || (!positional && !entrySymbol) || !args.has("--scope")
    || (outcome !== "one" && outcome !== "all") || maxDepth === null
    || (language !== undefined && !["ts", "js", "tsjs", "typescript", "javascript"].includes(language))) {
    return reject("MODEL_CALLS_REQUEST_REQUIRED", "provide an explicit scope, repository-relative entry file and symbol, and one or all");
  }
  const fileIsJavaScript = /\.[cm]?jsx?$/.test(entryFile);
  if ((language === "js" || language === "javascript") && !fileIsJavaScript
    || (language === "ts" || language === "typescript") && fileIsJavaScript) {
    return reject("MODEL_CALLS_LANGUAGE_MISMATCH", "the requested language does not match the entry file");
  }
  const requestId = randomUUID();
  const stateRef = `state:${requestId}:entry`;
  try {
    trace.stoppedAt = "source_observation";
    const metadataFiles = [...(continuity?.initialConfiguration?.metadataFiles ?? [])];
    const sourceScopes = scopes.filter(scope => {
      if (!["package.json", "tsconfig.json", "jsconfig.json"].includes(basename(scope))) return true;
      const file = repoRelative(repo, resolve(repo, scope));
      if (file === null) throw new TypeError("SOURCE_OUTSIDE_SCOPE: compiler configuration");
      metadataFiles.push(file);
      return false;
    });
    const initialConfiguration = metadataFiles.length === 0 ? continuity?.initialConfiguration : {
      snapshot: continuity?.initialConfiguration?.snapshot ?? { texts: new Map(), presence: new Map() },
      metadataFiles,
    };
    const workspaceSources = new Map();
    const scopeProofs = await Promise.all(sourceScopes.map(async scopeRef => ({
      scopeRef, enumeratedRefs: await observeTsJsCallGraphScope(repo, scopeRef),
    })));
    const sourceFiles = new Set(scopeProofs.flatMap(scope => scope.enumeratedRefs));
    if (!sourceFiles.has(entryFile)) return reject("SOURCE_OUTSIDE_SCOPE", "entry file is outside the observed TS/JS scopes");
    const verificationFiles = new Set();
    for (const rawFile of args.many("--read-file")) {
      const file = isAbsolute(rawFile) ? null : repoRelative(repo, resolve(repo, rawFile));
      if (!sourceFiles.has(file)) {
        return reject("SOURCE_OUTSIDE_SCOPE", `--read-file is not an authorized TS/JS source file: ${rawFile}`);
      }
      verificationFiles.add(file);
    }
    if (verificationFiles.size > 0) trace.verificationFiles = [...verificationFiles];
    const entryAnchor = positional
      ? await observeTsJsCallGraphAnchor({ repo, scope: sourceScopes, file: entryFile, position: { line, column } })
      : null;
    if (entryAnchor !== null) {
      const { text: _text, ...observedAnchor } = entryAnchor;
      trace.entryAnchor = { ...observedAnchor, position: { line, column } };
      if (entryAnchor.status !== "observed") return reject(entryAnchor.reason, "the source position has no unique supported caller");
      if (continuity?.expectedText !== undefined && entryAnchor.text !== continuity.expectedText) {
        return reject("SOURCE_OBSERVATION_CHANGED", "the observed call source differs from the retained value source");
      }
    }
    const entryDeclarationRef = entryAnchor?.declarationRef ?? `decl:${entryFile}#top:${entrySymbol}`;
    async function proposeExpansion({ file, declarationRef, reachedDepth, witnessPathRef, proof: source, reusedEntryCallSiteRef }) {
      const sites = [];
      const localReads = [];
      const unsupportedCalls = new Set(source.unsupported);
      const unadmittedSites = new Map(source.callSiteRefs.map(ref => [ref,
        unsupportedCalls.has(ref) ? "call_shape_unsupported" : "call_candidate_not_observed"]));
      let receiptRef;
      const proposals = [...source.namedImports, ...source.localCalls.map(site => ({
        callSiteRef: site.callSiteRef, importedName: site.calleeName, moduleSpecifier: null,
      }))];
      for (const site of proposals) {
        if (site.callSiteRef === reusedEntryCallSiteRef) {
          unadmittedSites.delete(site.callSiteRef);
          continue;
        }
        const local = site.moduleSpecifier === null;
        const workspace = !local && !site.moduleSpecifier.startsWith(".") && !fileIsJavaScript && maxDepth === 1
          && continuity?.allowWorkspaceExports && initialConfiguration !== undefined
          ? observeTsJsWorkspaceExport({ root: repo, scopes: [...sourceScopes, ...metadataFiles], metadataFiles,
            files: sourceFiles, caller: file, specifier: site.moduleSpecifier, configuration: initialConfiguration.snapshot })
          : undefined;
        const target = workspace ?? (local ? { kind: "resolved", file }
          : resolveLexicalModuleSpecifier(file, site.moduleSpecifier, sourceFiles));
        if (target.kind !== "resolved" || (!local && target.file === file)) {
          unadmittedSites.set(site.callSiteRef, target.kind === "resolved" ? "same_file_import_unsupported"
            : target.kind === "unavailable" ? target.reason : target.kind);
          continue;
        }
        if (workspace?.kind === "resolved") {
          trace.observations.push({ sequence: ++sequence, kind: "workspace_export", callSiteRef: site.callSiteRef,
            specifier: site.moduleSpecifier, file: workspace.file, link: workspace.link, manifest: workspace.manifest,
            config: workspace.config });
        }
        const mixed = isTypeScriptSourceName(file) !== isTypeScriptSourceName(target.file);
        if (mixed && repoRelative(repo, resolve(repo, dirname(file), site.moduleSpecifier)) !== target.file) {
          unadmittedSites.set(site.callSiteRef, "mixed_import_requires_exact_physical_source");
          continue;
        }
        const targetRef = `decl:${target.file}#top:${site.importedName}`;
        const relationRef = randomUUID();
        const sourceTexts = new Map();
        const family = { sourceGroup: "live-tsjs-calls", language: /\.[cm]?jsx?$/.test(file) ? "javascript" : "typescript",
          semanticStratum: "module_export", partition: "LIVE", derivationFamily: "live-tsjs-calls" };
        const bridge = await observeTsJsStepwiseRequest({
          ...family, sampleId: relationRef, entryFile: file, route: "lexical", stepId: "step:0", fromStepId: null,
          request: { requestRef: relationRef, requestedDeclaration: {
            declarationRef: targetRef, moduleRef: `module:${target.file}`, name: site.importedName,
            role: local ? "local" : "export", kind: "function", evidenceRefs: [],
          }, relationObligation: { requestRef: relationRef, pendingRelationRef: relationRef, callSiteRef: site.callSiteRef, calleeName: null } },
          producerRequest: { repo, language: family.language, scope: sourceScopes, files: [file, target.file],
            ...(mixed ? { mixedSourcePair: [file, target.file] } : {}) },
          remainingObligations: [], localCandidateCursor: { pendingRelationRef: relationRef, state: "closed", evidenceRefs: [] },
        }, {
          captureSource(file, text) { sourceTexts.set(file, text); },
          ...(workspace?.kind === "resolved" ? { workspaceImport: {
            callerFile: file, callSiteRef: site.callSiteRef, specifier: site.moduleSpecifier, targetFile: target.file,
          } } : {}),
        });
        if (!bridge.record) {
          unadmittedSites.set(site.callSiteRef, "candidate_source_unavailable");
          trace.observations.push({ sequence: ++sequence, kind: "candidate_source", file, declarationRef,
            site: site.callSiteRef, status: "unavailable", reasons: bridge.reasons,
            coverage: bridge.sourceCoverage ?? null, reads: bridge.sourceReads ?? [] });
          continue;
        }
        const [episode] = readStepwiseEpisodeRecords(family, [bridge.record]);
        const receipt = episode.receipts.find(receipt => receipt.origin === "source_observation"
          && receipt.action === "read_source" && receipt.producerSource?.kind === "nnanything.tsjs.producer-source.lexical.v1");
        if (receipt?.producerSource) {
          localReads.push({ receiptRef: receipt.receiptId, callSiteRef: site.callSiteRef,
            files: successfulProducerFiles(receipt.producerSource.producerRequest, receipt.producerSource.coverage) });
        }
        const bindingCandidateRef = local ? targetRef : relationStepContext(episode).candidateGroup.candidates
          .find(candidate => candidate.optionSemantics === "judge=true")?.bindingProjection?.symbolRef;
        if (!bindingCandidateRef) {
          unadmittedSites.set(site.callSiteRef, "model_candidate_unavailable");
          continue;
        }
        if (workspace?.kind === "resolved") workspaceSources.set(site.callSiteRef, sourceTexts);
        receiptRef ??= receipt?.receiptId;
        sites.push({ callSiteRelationRef: site.callSiteRef, candidates: [{ episode, bindingCandidateRef, sourceTexts }] });
        unadmittedSites.delete(site.callSiteRef);
      }
      trace.observations.push({ sequence: ++sequence, kind: "body_expansion", file, declarationRef, reachedDepth, witnessPathRef,
        callSiteRefs: source.callSiteRefs, unsupported: source.unsupported, localReads,
        ...(source.outsideRootCallSiteRefs === undefined ? {} : { outsideRootCallSiteRefs: source.outsideRootCallSiteRefs }),
        ...(reusedEntryCallSiteRef === undefined ? {} : { reusedEntryCallSiteRef }),
        unadmittedSites: [...unadmittedSites].map(([callSiteRef, reason]) => ({ callSiteRef, reason })),
        admittedCallSiteRefs: sites.map(site => site.callSiteRelationRef) });
      return { declarationRef, receiptRef: receiptRef ?? `observation:${requestId}:${reachedDepth}:${declarationRef}`, sites };
    }
    trace.stoppedAt = "inference";
    const result = await runTsJsObservedCallGraph({
      requestId, repo, entryFile, packagePath: resolve(packagePath),
      allowIsolatedLocalDiagnostics: continuity?.allowIsolatedLocalDiagnostics === true,
      graph: { entryDeclarationRef, maxDepth, outcome, scopeRefs: sourceScopes,
        ...(entryAnchor === null ? {} : { entryCallSiteRef: entryAnchor.callSiteRef }) },
      ...(entryAnchor === null ? {} : { entryAnchorText: entryAnchor.text }),
      ...(continuity?.onConfigurationObserved === undefined ? {} : { onConfigurationObserved: continuity.onConfigurationObserved }),
      ...(initialConfiguration === undefined ? {} : { initialConfiguration }),
      scopeProofs, proposeExpansion, verificationFiles: [...verificationFiles],
      entryWitness: { stateRef, witnessPathRef: `entry:${requestId}`, evidenceRefs: [`source:${requestId}:entry`] },
      onStepSelection(capture) {
        trace.selections.push({ sequence: ++sequence, stepId: capture.stepId, ...capture.chosen,
          candidateScores: capture.candidates.map(({ candidateRef, score }) => ({ candidateRef, score })),
          ...(args.has("--full") ? { candidateInputs: capture.candidates.map(({ candidateRef, vector, missingMode }) =>
            ({ candidateRef, vector, missingMode })) } : {}) });
      },
    });
    if (result.kind !== "run_result") return { ...base, status: "incomplete", result };
    const { acceptedRoot, report } = result;
    trace.bodyReceipts = report.evidence.filter(item => item.payload.kind === "body_receipt");
    const frame = report.frames.find(item => item.frameId === acceptedRoot.rootFrameId);
    const cursor = frame?.cursor;
    const bodyGaps = bodyCoverageGaps(cursor, report.evidence);
    const workspaceGaps = [];
    const invalidatedEdges = new Set();
    if (workspaceSources.size > 0) {
      const interrupted = trace.bodyReceipts.find(item => item.payload.purpose === "freshness" && item.payload.result !== "current");
      for (const relation of cursor?.ledgers.relations ?? []) {
        const sources = workspaceSources.get(relation.callSiteRelationRef);
        if (!sources || relation.confirmedEdgeRef === null) continue;
        const reason = interrupted?.payload.reason ?? checkTsJsRelationConfiguration(repo,
          [...sourceScopes, ...metadataFiles], initialConfiguration.snapshot, sources);
        if (reason === null) continue;
        invalidatedEdges.add(relation.confirmedEdgeRef);
        workspaceGaps.push({ gapRef: `${relation.pendingRelationRef}:workspace_freshness`, kind: "evidence_insufficient",
          ownerRef: relation.callSiteRelationRef, pendingRelationRef: relation.pendingRelationRef,
          evidenceRefs: relation.evidenceRefs, receiptRef: interrupted?.id ?? relation.receiptRef, reason });
      }
    }
    const gaps = [...(cursor?.gaps ?? []), ...bodyGaps, ...workspaceGaps];
    const achieved = workspaceGaps.length === 0 && report.control.outcome === "completed" && report.control.stopReason === "root_evaluation"
      && report.rootEvaluation.result === "satisfied";
    const primaryError = report.errors.find(error => error.errorId === report.primaryErrorId);
    const coverageStopped = workspaceGaps.length > 0 || (primaryError?.code === "evidence_unavailable" && gaps.length > 0);
    const coverage = cursor == null ? null : {
      ...cursor.coverage,
      status: coverageStopped ? "partial" : cursor.coverage.status,
      openGapRefs: coverageStopped
        ? gaps.map(gap => gap.gapRef)
        : [...cursor.coverage.openGapRefs, ...bodyGaps.map(gap => gap.gapRef)],
    };
    trace.stoppedAt = coverageStopped ? "coverage_incomplete" : report.control.stopReason;
    return { ...base, status: achieved ? "achieved" : "incomplete", model: acceptedRoot.rootBindings,
      ...(coverageStopped ? { reasonCode: "MODEL_CALL_COVERAGE_INCOMPLETE" } : {}),
      coverage, edges: (cursor?.ledgers.edgeOccurrences ?? []).filter(edge => !invalidatedEdges.has(edge.confirmedEdgeRef)), gaps,
      stop: cursor?.stop ?? null, result };
  } catch (error) {
    if (error.entryObservation !== undefined) {
      trace.stoppedAt = "entry_observation";
      trace.entry = error.entryObservation;
      return { ...base, status: "incomplete", reasonCode: trace.entry.reason, edges: [] };
    }
    return reject(error.code ?? "MODEL_CALLS_FAILED", error.message);
  }
}
