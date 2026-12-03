import { randomUUID } from "node:crypto";
import { isAbsolute, relative, resolve, sep } from "node:path";
import {
  createTsJsFileBackedStepExecutor,
  runTsJsUnifiedMultiStepDecision,
} from "../../dist/adapters/tsjs-unified-recursive.js";
import {
  observeTsJsStepwiseRequest,
  readStepwiseEpisodeRecords,
} from "../../dist/training/unified-student-converter.js";

const relationOptions = new Set([
  "--repo", "--scope", "--language", "--model-package", "--call-site", "--target-file",
  "--read-file", "--symbol", "--compact", "--no-log", "--no-model",
]);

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
  const callSiteRef = args.one("--call-site");
  const callLocation = /^call:(.+)@([1-9]\d*):([1-9]\d*)-[1-9]\d*:[1-9]\d*$/.exec(callSiteRef ?? "");
  const callerFile = callLocation?.[1];
  const targetFile = args.one("--target-file");
  const symbol = args.one("--symbol");
  const requestedLanguage = args.one("--language")?.toLowerCase();
  const inferredLanguage = callerFile !== undefined && /\.[cm]?jsx?$/.test(callerFile) ? "js" : "ts";
  const type = requestedLanguage === undefined || requestedLanguage === "tsjs" ? inferredLanguage : requestedLanguage;
  const language = ({ ts: "typescript", js: "javascript", typescript: "typescript", javascript: "javascript" })[type];
  if (!callerFile || !targetFile || !symbol || args.many("--symbol").length !== 1 || symbol.includes(",") || !language) {
    return reject("MODEL_RELATION_REQUEST_REQUIRED", "provide one call-site reference, --target-file and --symbol for a top-level exported function");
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
  let episodes;
  try {
    const bridge = await observeTsJsStepwiseRequest({
      ...family, sampleId: requestRef, entryFile: callerFile, route: "lexical",
      request: { requestRef, requestedDeclaration,
        relationObligation: { requestRef, pendingRelationRef, callSiteRef, calleeName: null } },
      stepId: "step:0", fromStepId: null, remainingObligations: [],
      localCandidateCursor: { pendingRelationRef, state: "closed", evidenceRefs: [] },
      producerRequest: { repo: root, language, scope: scopes, files },
    });
    if (bridge.record === null) {
      return { ...reject("SOURCE_OBSERVATION_UNAVAILABLE", bridge.reasons.join("; ")), status: "incomplete" };
    }
    episodes = readStepwiseEpisodeRecords(family, [bridge.record]);
  } catch (error) {
    return reject(error.code ?? "SOURCE_OBSERVATION_FAILED", error.message ?? String(error));
  }
  trace.reads = episodes.flatMap(episode => (episode.receipts ?? []).map(receipt => ({
    receiptId: receipt.receiptId, action: receipt.action, outcome: receipt.outcome, evidenceRefs: receipt.evidenceRefs,
  })));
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
      const observedFiles = new Set(files.map(file => resolve(root, file)));
      const index = indexTsJsCode({
        root, files, requireValueEvidenceFor: callerFile,
        view: {
          ...view,
          readFile: file => tsjsFilePattern.test(file) && !observedFiles.has(file) ? undefined : view.readFile(file),
        },
      });
      const call = index.callTargets.find(({ source }) => source.file === callerFile
        && source.line === Number(callLocation[2]) && source.col === Number(callLocation[3]));
      const target = call?.target ?? null;
      trace.confirmation = { backend: index.trace.backend, reads: index.trace.reads, target };
      const agrees = target !== null
        && (resolve(root, target.file) === resolve(root, targetFile) && target.name === symbol) === judgement;
      if (!agrees) {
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
