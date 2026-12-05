import { randomUUID } from "node:crypto";
import { lstat, stat } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { forwardUnifiedScore } from "../../training/unified-forward.js";
import {
  encodeLiteralSearchGroup, LITERAL_SEARCH_RECHECK_ENCODER_VERSION, LITERAL_SEARCH_INITIAL_OBSERVATION,
  type LiteralSearchObservation,
} from "../../training/literal-search-encoder.js";
import { loadLiteralSearchPackage } from "../../training/literal-search-package.js";
import { resolveCapabilities } from "./directory-command-search.js";
import type { ObservedObjectRef } from "./entry-inspection.js";
import type {
  CliFilesystemSandbox, DirectoryRef, SessionRef, SemanticDirectorySearchContentCall,
  DirectorySearchContentObservation,
} from "./filesystem-sandbox.js";

export async function loadLiteralSearchModel(packagePath: string) {
  return { binding: await loadLiteralSearchPackage(packagePath) };
}

/** Executes one request with up to two model-selected rg attempts. */
export async function runUnifiedLiteralSearch(input: {
  readonly model: Awaited<ReturnType<typeof loadLiteralSearchModel>>;
  readonly sandbox: CliFilesystemSandbox;
  readonly session: SessionRef;
  readonly directory: DirectoryRef;
  readonly exactFile?: ObservedObjectRef;
  readonly queryLiteral: string;
  readonly stdoutByteGrant?: readonly [number, number];
}) {
  const { model, sandbox, session, directory, exactFile, queryLiteral, stdoutByteGrant } = input;
  if (!queryLiteral || /[\0\r\n]/.test(queryLiteral)) {
    throw new TypeError("literal search requires a nonempty literal without NUL, CR or LF");
  }
  // This resolver only checks PATH. Do not dispatch a fallback grep search.
  const capabilities = await resolveCapabilities(false);
  if (capabilities.rg === null) {
    throw Object.assign(new Error("literal search requires ripgrep on PATH"), { code: "RG_REQUIRED" });
  }
  await sandbox.validateDirectoryRef(directory);
  const resolvedDirectory = await sandbox.resolveDirectory(directory);
  const before = sandbox.getSession(session);
  if (directory.scenarioId !== session.scenarioId || directory.sessionId !== session.sessionId) {
    throw new TypeError("literal search directory must belong to the selected session");
  }
  const { binding } = model;
  let limits: readonly [number, number] | undefined;
  if (stdoutByteGrant !== undefined) {
    const [first, second] = stdoutByteGrant;
    if (!Number.isSafeInteger(first) || !Number.isSafeInteger(second) || first < 1 || second <= first) {
      throw new TypeError("search stdout grant must contain two increasing positive safe integers");
    }
    if (binding.encoderVersion !== LITERAL_SEARCH_RECHECK_ENCODER_VERSION) {
      throw Object.assign(new Error("search stdout grant requires a recheck model package"), { code: "MODEL_INCOMPATIBLE" });
    }
    limits = [first, second];
  }
  const requestId = randomUUID();
  const readScopeIdentity = async () => {
    if (exactFile) {
      await sandbox.validateObservedObject(exactFile);
      const current = await lstat(exactFile.absolutePath, { bigint: true });
      if (!current.isFile() || current.dev !== BigInt(exactFile.identity.dev!) || current.ino !== BigInt(exactFile.identity.ino!)) {
        throw Object.assign(new Error("Explicit file identity changed"), { code: "STALE_REFERENCE" });
      }
      return [exactFile.absolutePath, current.dev.toString(), current.ino.toString(), current.size.toString(),
        current.mtimeNs.toString(), current.ctimeNs.toString()];
    }
    await sandbox.validateDirectoryRef(directory);
    const path = await sandbox.resolveDirectory(directory);
    const current = await stat(path.physicalPath, { bigint: true });
    return [path.physicalPath, current.dev, current.ino, current.mtimeNs, current.ctimeNs];
  };
  const scopeIdentity = limits === undefined && exactFile === undefined ? undefined : await readScopeIdentity();
  const makeCall = (maxStdoutBytes?: number): SemanticDirectorySearchContentCall => ({
    operation: "directory.search.content", parameters: { session, directory, queryLiteral, fileFilter: null,
      ...(exactFile === undefined ? {} : { exactFile }),
      ignorePolicy: "ripgrep_default", ...(maxStdoutBytes === undefined ? {} : { explicitLimits: { maxStdoutBytes } }) },
  });
  const firstCall = makeCall(limits?.[0]);
  const context = {
    requestId, stateId: `${requestId}:initial`, session, sessionSnapshot: before,
    directory: resolvedDirectory, queryLiteral, policy: "ripgrep_default", cardinality: "all",
    ...(exactFile === undefined ? {} : { exactFile, scopeIdentity }),
    satisfactionThreshold: 100,
    model: { packageRef: binding.packageRef, modelId: binding.modelId, version: binding.version,
      route: binding.route, encoderVersion: binding.encoderVersion },
    stdoutByteGrant: limits ?? null,
  };
  function decide(observation: LiteralSearchObservation) {
    const candidateInputs = encodeLiteralSearchGroup(observation, binding.encoderVersion);
    const scores = candidateInputs.map(({ action, vector }) => ({
      action, score: forwardUnifiedScore(vector, binding.tensors),
    }));
    const ordered = [...scores].sort((a, b) => b.score - a.score);
    const finite = scores.every(candidate => Number.isFinite(candidate.score));
    const unique = finite && ordered[0]!.score > ordered[1]!.score;
    return { observation, scores, candidateInputs, selectedAction: unique ? ordered[0]!.action : null,
      reason: !finite ? "MODEL_SCORE_NONFINITE" : !unique ? "MODEL_SCORE_TIE" : null };
  }
  const pre = decide(LITERAL_SEARCH_INITIAL_OBSERVATION);
  const steps: unknown[] = [{ stage: "pre", ...context, call: firstCall, receiptRef: null, ...pre }];
  const modelMetadata = context.model;
  if (pre.selectedAction !== "SEARCH_RG") {
    return { status: "incomplete" as const, coverage: "unknown" as const, rootFact: "unknown",
      terminalAction: pre.selectedAction, matchedLines: [], reasons: [pre.reason ?? "MODEL_STOPPED_BEFORE_SEARCH"],
      modelMetadata, steps, commands: [], receipt: null, dispatch: null };
  }
  const commands: DirectorySearchContentObservation["spawnLedger"][number][] = [];
  const priorReasons: string[] = [];
  let first: DirectorySearchContentObservation | undefined;
  let firstReceiptRef: string | null = null;
  let stateId = context.stateId;
  for (const attempt of [1, 2] as const) {
    const call = attempt === 1 ? firstCall : makeCall(limits![1]);
    const dispatch = { ...context, stateId, dispatchId: `${requestId}:dispatch:${attempt}`, attempt,
      action: attempt === 1 ? "SEARCH_RG" : "RECHECK_RG", call, priorReceiptRef: firstReceiptRef,
      dispatchesRemaining: attempt === 1 && limits !== undefined ? 1 : 0 };
    const receipt = await sandbox.execute(call);
    const execution = receipt.execution;
    const receiptRef = execution.runId;
    const observation = execution.status === "succeeded" && execution.observation.kind === "directory.search.content"
      ? execution.observation : undefined;
    if (observation) commands.push(...observation.spawnLedger);
    const child = observation?.spawnLedger.find(command => command.purpose === "search_command");
    const exactReceipt = observation !== undefined && child !== undefined && execution.executorInvoked === true
      && isDeepStrictEqual(receipt.call, call)
      && isDeepStrictEqual(observation.directory, directory)
      && isDeepStrictEqual(observation.exactFile, exactFile)
      && (exactFile === undefined || observation.argv.at(-1) === exactFile.absolutePath)
      && observation.physicalDirectory === resolvedDirectory.physicalPath && observation.queryLiteral === queryLiteral
      && isDeepStrictEqual(receipt.session_before, before) && isDeepStrictEqual(receipt.session_after, before)
      && observation.toolUsed === "rg" && observation.executable === capabilities.rg
      && observation.spawnLedger.filter(command => command.purpose === "search_command").length === 1
      && child.cmd === observation.executable && child.cwd === observation.physicalDirectory
      && isDeepStrictEqual(child.args, observation.argv)
      && (first === undefined || (observation.executable === first.executable && isDeepStrictEqual(observation.argv, first.argv)));
    if (!exactReceipt) {
      const reason = execution.status === "failed" ? execution.error.code
        : observation === undefined ? "SEARCH_OBSERVATION_KIND_MISMATCH" : "SEARCH_RECEIPT_BINDING_MISMATCH";
      steps.push({ stage: "receipt_rejected", ...context, stateId, dispatch, receiptRef, receipt, reason });
      const retainedMatches = exactFile === undefined ? first : undefined;
      return { status: "incomplete" as const, coverage: first === undefined ? "unknown" as const : "partial" as const,
        rootFact: "unknown", terminalAction: null, matchedLines: retainedMatches?.matchedLines ?? [], rgMatches: retainedMatches?.rgMatches,
        reasons: [...priorReasons, reason], modelMetadata, steps, commands, receipt, dispatch };
    }
    const { matchedLines, rgMatches, coverage } = observation;
    const anyMatches = (rgMatches ?? matchedLines).length > 0;
    const capped = coverage === "partial" && !observation.normalCompleted && observation.stderr === ""
      && observation.reasons.length === 1 && observation.reasons[0] === "stdout_max_bytes_exceeded"
      && (observation.exitCode !== null || observation.signal !== null);
    const unchanged = scopeIdentity === undefined
      || await readScopeIdentity().then(current => isDeepStrictEqual(scopeIdentity, current), () => false);
    const secondMatches = new Set(rgMatches?.map(record => JSON.stringify(record)));
    const changedMatches = attempt === 2 && coverage === "complete"
      && first?.rgMatches?.some(record => !secondMatches.has(JSON.stringify(record)));
    const bindingStable = unchanged && !changedMatches;
    const effectiveCoverage = bindingStable ? coverage : "partial";
    const eligible = attempt === 1 && capped && limits !== undefined && bindingStable;
    const post = decide({ coverage: effectiveCoverage, matches: anyMatches ? "some" : "none",
      ...(eligible ? { recheck: "stdout_limit_with_grant" as const } : {}) });
    const rootFact = exactFile && !bindingStable ? "unknown"
      : anyMatches ? "holds" : effectiveCoverage === "complete" ? "refuted" : "unknown";
    const expectedAction = effectiveCoverage !== "complete" ? "STOP_INCOMPLETE" : anyMatches ? "STOP_MATCHES" : "STOP_NO_MATCH";
    const completeEvidence = effectiveCoverage === "complete" && observation.normalCompleted
      && observation.signal === null && observation.exitCode === (anyMatches ? 0 : 1);
    const completed = completeEvidence && post.selectedAction === expectedAction;
    const nextStateId = `${requestId}:post:${attempt}`;
    steps.push({ stage: "post", ...context, stateId: nextStateId, previousStateId: stateId,
      call, dispatch, receiptRef, receipt, ...post, rootFact, expectedAction, completed });
    if (post.selectedAction === "RECHECK_RG" && eligible && bindingStable) {
      first = observation;
      firstReceiptRef = receiptRef;
      stateId = nextStateId;
      priorReasons.push(...observation.reasons);
      continue;
    }
    const reasons = [...priorReasons, ...observation.reasons];
    if (!bindingStable) reasons.push("SEARCH_OBSERVED_SCOPE_CHANGED");
    if (post.reason) reasons.push(post.reason);
    else if (post.selectedAction !== expectedAction && post.selectedAction !== "RECHECK_RG") {
      reasons.push("MODEL_TERMINAL_CONTRADICTS_RECEIPT");
    }
    if (coverage === "complete" && !completeEvidence) reasons.push("SEARCH_COMPLETION_EVIDENCE_MISSING");
    return { status: completed ? anyMatches ? "matches" as const : "not_found" as const : "incomplete" as const,
      coverage: effectiveCoverage, rootFact, terminalAction: post.selectedAction,
      matchedLines: exactFile && !bindingStable ? [] : matchedLines, reasons: [...new Set(reasons)],
      ...(rgMatches === undefined ? {} : { rgMatches: exactFile && !bindingStable ? [] : rgMatches }),
      modelMetadata, steps, commands, receipt, dispatch };
  }
  throw new TypeError("search attempt budget was exhausted without a terminal receipt");
}
