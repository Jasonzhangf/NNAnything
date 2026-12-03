import { randomUUID } from "node:crypto";
import { isAbsolute, relative, resolve, sep } from "node:path";
import {
  createTsJsFileBackedStepExecutor,
  runTsJsUnifiedMultiStepDecision,
} from "../../dist/adapters/tsjs-unified-recursive.js";
import {
  observeTsJsStepwiseRequest,
  observeTsJsStepwiseRequestAtPosition,
  readStepwiseEpisodeRecords,
} from "../../dist/training/unified-student-converter.js";
import { tsJsCodePointOffsets } from "../../dist/adapters/cli/tsjs-symbol-table-adapter.js";
import { repoRelative } from "../../dist/adapters/cli/source-path.js";

const relationOptions = new Set([
  "--repo", "--scope", "--language", "--model-package", "--call-site", "--target-file",
  "--read-file", "--symbol", "--anchor-file", "--anchor-line", "--anchor-column",
  "--compact", "--no-log", "--no-model",
]);

const positionOptions = ["--anchor-file", "--anchor-line", "--anchor-column"];

function sourceOffsets(text, span) {
  return text === undefined || span == null ? null : tsJsCodePointOffsets(text, span);
}

function matchesSpan(location, file, offsets) {
  return offsets !== null && location?.file === file
    && location.offset === offsets.offset && location.endOffset === offsets.endOffset;
}

function matchesDirectImport(directImport, observation, text) {
  const ref = /^import:(.+)@([1-9]\d*):([1-9]\d*)-([1-9]\d*):([1-9]\d*)$/.exec(observation.importDeclarationRef ?? "");
  if (directImport == null || ref === null || ref[1] !== observation.callerFile) return false;
  const [, file, startLine, startCol, endLine, endCol] = ref;
  const offsets = sourceOffsets(text, { startLine: Number(startLine), startCol: Number(startCol),
    endLine: Number(endLine), endCol: Number(endCol) });
  return matchesSpan(directImport.source, file, offsets)
    && directImport.moduleFile === observation.sourceModuleFile
    && directImport.moduleSpecifier === observation.moduleSpecifierRaw
    && directImport.importedName === observation.sourceName && directImport.localName === observation.targetName;
}

export async function queryTsJsRelation(root, scopes, args, view) {
  const trace = { backend: "unified_tsjs_model", scopes, reads: [], selections: [], stoppedAt: "request" };
  const reject = (reasonCode, message) => ({
    schema: "nnanything.nn-code.model-relation.v1", status: "rejected", reasonCode, message, trace,
  });
  const packagePath = args.one("--model-package");
  if (!packagePath || args.has("--no-model")) {
    return reject("MODEL_PACKAGE_REQUIRED", "provide a trained model package with --model-package");
  }
  const unsupported = args.keys().find(flag => !relationOptions.has(flag));
  if (unsupported !== undefined) {
    return reject("MODEL_RELATION_OPTION_UNSUPPORTED", `unsupported model relation option ${unsupported}`);
  }
  let callSiteRef = args.one("--call-site");
  const callLocation = /^call:(.+)@[1-9]\d*:[1-9]\d*-[1-9]\d*:[1-9]\d*$/.exec(callSiteRef ?? "");
  const hasPosition = positionOptions.some(option => args.has(option));
  if (hasPosition && args.has("--call-site")) {
    return reject("MODEL_RELATION_REQUEST_AMBIGUOUS", "provide either --call-site or the three --anchor options");
  }
  const [file, line, column] = positionOptions.map(option => args.one(option));
  const positiveInteger = value => /^[1-9]\d*$/.test(value ?? "") && Number.isSafeInteger(Number(value));
  const position = hasPosition && file && positiveInteger(line) && positiveInteger(column)
    && positionOptions.every(option => args.many(option).length === 1)
    ? { line: Number(line), column: Number(column) } : null;
  if (hasPosition && position === null) {
    return reject("MODEL_RELATION_REQUEST_REQUIRED", "provide --anchor-file, --anchor-line and --anchor-column exactly once");
  }
  const callerFile = position === null ? callLocation?.[1] : (repoRelative(root, resolve(root, file)) ?? undefined);
  const targetFile = args.one("--target-file");
  const symbol = args.one("--symbol");
  const requestedLanguage = args.one("--language")?.toLowerCase();
  const inferredLanguage = callerFile !== undefined && /\.[cm]?jsx?$/.test(callerFile) ? "js" : "ts";
  const type = requestedLanguage === undefined || requestedLanguage === "tsjs" ? inferredLanguage : requestedLanguage;
  const language = ({ ts: "typescript", js: "javascript", typescript: "typescript", javascript: "javascript" })[type];
  if (!callerFile || !targetFile || !symbol || args.many("--symbol").length !== 1 || symbol.includes(",") || !language) {
    return reject("MODEL_RELATION_REQUEST_REQUIRED", "provide a call site or position and one --target-file and --symbol");
  }
  if (resolve(root, callerFile) === resolve(root, targetFile)) {
    return reject("MODEL_RELATION_REQUEST_UNSUPPORTED", "the model relation entry requires a target in a different module");
  }
  const files = [...new Set([callerFile, targetFile, ...args.many("--read-file")])];
  trace.requestedFiles = files;
  const outsideScope = files.find(file => !scopes.some(scope => {
    const fromScope = relative(resolve(root, scope), resolve(root, file));
    return !isAbsolute(fromScope) && fromScope !== ".." && !fromScope.startsWith(`..${sep}`);
  }));
  if (outsideScope !== undefined) {
    return reject("SOURCE_OUTSIDE_SCOPE", `source file is outside the requested scope: ${outsideScope}`);
  }
  const sourceGroup = "live-tsjs-relation";
  const family = { sourceGroup, language, semanticStratum: "module_export", partition: "LIVE", derivationFamily: sourceGroup };
  const requestRef = randomUUID();
  const pendingRelationRef = `relation:${requestRef}`;
  const requestedDeclaration = {
    declarationRef: `decl:${targetFile}#top:${symbol}`,
    moduleRef: `module:${targetFile}`,
    name: symbol, role: "export", kind: "function", evidenceRefs: [],
  };
  trace.stoppedAt = "source_observation";
  if (position !== null) trace.anchor = { file: callerFile, ...position, columnUnit: "unicode_code_point" };
  let episodes;
  try {
    const relationObligation = { requestRef, pendingRelationRef, calleeName: null };
    const request = { requestRef, requestedDeclaration, relationObligation };
    const input = {
      ...family, sampleId: requestRef, entryFile: callerFile,
      stepId: "step:0", fromStepId: null, remainingObligations: [],
      localCandidateCursor: { pendingRelationRef, state: "closed", evidenceRefs: [] },
      producerRequest: { repo: root, language, scope: scopes, files },
    };
    const bridge = position === null
      ? await observeTsJsStepwiseRequest({
        ...input, route: "lexical", request: { ...request, relationObligation: { ...relationObligation, callSiteRef } },
      })
      : await observeTsJsStepwiseRequestAtPosition({ ...input, request }, position);
    if (bridge.record === null) {
      return { ...reject("SOURCE_OBSERVATION_UNAVAILABLE", bridge.reasons.join("; ")), status: "incomplete" };
    }
    episodes = readStepwiseEpisodeRecords(family, [bridge.record]);
    callSiteRef = episodes[0]?.callSiteRef;
  } catch (error) {
    return reject(error.code ?? "SOURCE_OBSERVATION_FAILED", error.message ?? String(error));
  }
  trace.reads = episodes.flatMap(episode => (episode.receipts ?? []).map(receipt => ({
    receiptId: receipt.receiptId, action: receipt.action, outcome: receipt.outcome, evidenceRefs: receipt.evidenceRefs,
  })));
  const observed = episodes.flatMap(episode => (episode.receipts ?? []).map(receipt => receipt.producerSource))
    .find(source => source?.kind === "nnanything.tsjs.producer-source.lexical.v1"
      && source.rawObservation.callSiteRef === callSiteRef && source.rawObservation.callerFile === callerFile);
  trace.sourceCoverage = observed?.coverage ?? null;
  trace.stoppedAt = "inference";
  try {
    const result = await runTsJsUnifiedMultiStepDecision({
      requestId: requestRef, packagePath: resolve(packagePath), episodes, grantedEffects: ["read_only"],
      executor: createTsJsFileBackedStepExecutor({ sourceRoot: root, files }),
      onStepSelection(capture) {
        trace.selections.push({ stepId: capture.stepId, ...capture.chosen });
      },
    });
    const modelCompletion = result.rootCompletion;
    let completion = modelCompletion;
    let judgement = modelCompletion.queryCompletion === "complete_true" ? true
      : modelCompletion.queryCompletion === "complete_false" ? false : null;
    if (judgement !== null) {
      trace.stoppedAt = "confirmation";
      const { indexTsJsCode, tsjsFilePattern } = await import("../../dist/adapters/cli/tsjs-code-index.js");
      const coveredFiles = episodes[0]?.coverage?.coveredModules ?? [];
      const observedFiles = new Set(coveredFiles.map(file => resolve(root, file)));
      const index = indexTsJsCode({
        root, files: coveredFiles, requireValueEvidenceFor: callerFile,
        view: {
          ...view,
          readFile: file => tsjsFilePattern.test(file) && !observedFiles.has(file) ? undefined : view.readFile(file),
        },
      });
      const callerText = view.readFile(resolve(root, callerFile));
      const callOffsets = sourceOffsets(callerText, observed?.rawObservation.calleeSpan);
      const calls = index.callTargets.filter(({ source }) => matchesSpan(source, callerFile, callOffsets));
      const call = calls.length === 1 ? calls[0] : undefined;
      const target = call?.target ?? null;
      const requested = index.declarations.filter(({ declaration, namedFunctionExport }) => namedFunctionExport
        && resolve(root, declaration.file) === resolve(root, targetFile) && declaration.name === symbol);
      const requestedTarget = requested.length === 1 ? requested[0].declaration : null;
      const observedSymbol = observed?.sourceSymbols.length === 1 ? observed.sourceSymbols[0] : undefined;
      const verifyImport = observed?.rawObservation.bindingKind === "import";
      const observedTargetMatches = observedSymbol !== undefined && matchesSpan(target, observedSymbol.file,
        sourceOffsets(view.readFile(resolve(root, observedSymbol.file)), observedSymbol.nameSpan));
      const reason = target === null ? "call_span_unconfirmed" : requestedTarget === null ? "requested_declaration_unconfirmed"
        : verifyImport && !matchesDirectImport(call.directImport, observed.rawObservation, callerText) ? "observed_import_unconfirmed"
        : verifyImport && !observedTargetMatches ? "observed_declaration_unconfirmed"
        : (target.symbolId === requestedTarget.symbolId) !== judgement ? "model_disagrees" : null;
      trace.confirmation = { backend: index.trace.backend, reads: index.trace.reads,
        source: call?.source ?? null, directImport: call?.directImport ?? null, target, requestedTarget, reason };
      if (reason !== null) {
        judgement = null;
        completion = {
          ...modelCompletion,
          positiveRootSatisfied: false,
          positiveRootGaps: [...modelCompletion.positiveRootGaps, { code: "CALL_BINDING_NOT_CONFIRMED", refs: [] }],
          queryCompletion: "incomplete",
        };
      }
    }
    trace.stoppedAt = judgement === null ? "incomplete" : "completed";
    return {
      schema: "nnanything.nn-code.model-relation.v1",
      status: judgement === null ? "incomplete" : "achieved",
      judgement, callSiteRef, requestedDeclaration, model: result.modelBinding,
      completion,
      steps: result.steps.map(step => ({ choice: step.candidateChoice, execution: step.executionReceipt })),
      trace,
    };
  } catch (error) {
    return reject(error.code ?? "MODEL_EXECUTION_FAILED", error.message ?? String(error));
  }
}
