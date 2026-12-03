import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { loadCliHybridSearchModel, runCliCommandSearchGoal } from "../../dist/cli-command-search.js";
import { COMMAND_SEARCH_EVIDENCE_KIND } from "../../dist/adapters/cli/command-search-contract.js";
import {
  createReadOnlyCliFilesystemSandbox,
  DEFAULT_READ_ONLY_SESSION_ID,
} from "../../dist/adapters/cli/filesystem-sandbox.js";

const searchOptions = new Set([
  "--repo", "--scope", "--model-package", "--handwired-root", "--pattern", "--fixed-strings",
  "--case-sensitive", "--compact", "--no-log", "--no-model",
]);

export function modelSearchCompletion(domain) {
  if (domain.coverage !== "complete") return false;
  const terminal = domain.stepTrace.at(-1);
  if (terminal?.commandReceipt !== null
    || !domain.spawnLedger.some(command => command.purpose === "search_command" && command.toolUsed === "rg")) {
    return false;
  }
  return domain.resolution === "matched" && terminal.E.predictedLabel === "satisfied"
      && terminal.D?.predictedLabel === "RETURN_RESULT"
    || domain.resolution === "not_found" && terminal.E.predictedLabel === "unsatisfied"
      && terminal.D?.predictedLabel === "REPORT_NO_MATCH";
}

export async function searchWithModel(root, scopes, args) {
  const trace = { backend: "cli.hybrid-search", scopes, steps: [], commands: [], diagnostics: [], stoppedAt: "request" };
  const report = { schema: "nnanything.nn-code.model-search.v1", matches: [], trace };
  const reject = (reasonCode, message) => ({ ...report, status: "rejected", reasonCode, message });
  const packagePath = args.one("--model-package");
  if (!packagePath || args.has("--no-model")) {
    return reject("MODEL_PACKAGE_REQUIRED", "provide a trained search package with --model-package");
  }
  const unsupported = args.keys().find(flag => !searchOptions.has(flag));
  if (unsupported !== undefined) {
    return reject("MODEL_SEARCH_OPTION_UNSUPPORTED", `unsupported model search option ${unsupported}`);
  }
  const patterns = args.many("--pattern");
  if (scopes.length !== 1 || patterns.length !== 1 || !patterns[0] || !args.has("--fixed-strings")) {
    return reject("MODEL_SEARCH_REQUEST_REQUIRED", "provide one directory scope and one --fixed-strings pattern");
  }
  try {
    trace.stoppedAt = "model_load";
    const handwiredRoot = args.one("--handwired-root");
    const l2Model = await loadCliHybridSearchModel({ packagePath: resolve(packagePath), handwiredRoot });
    trace.stoppedAt = "scope_binding";
    const sandbox = await createReadOnlyCliFilesystemSandbox({ root, allowReadOnlySearch: true });
    try {
      const session = sandbox.bindSession(DEFAULT_READ_ONLY_SESSION_ID);
      const directory = await sandbox.bindDirectory(session, scopes[0]);
      trace.stoppedAt = "inference";
      const { domain, response } = await runCliCommandSearchGoal({
        requestId: randomUUID(),
        goal: {
          kind: "file.property",
          property: "file.property.content.bytes",
          target: {
            kind: "cli.command-search-scope", scopeRefs: [directory], fileFilter: null,
            ignorePolicy: "ripgrep_default",
          },
          requirement: { kind: "contains_literal", queryLiteral: patterns[0], cardinality: "all" },
        },
      }, { sandbox, session, l2Model });
      trace.steps = domain.stepTrace;
      trace.commands = domain.spawnLedger;
      for (const { payload } of response.report?.evidence ?? []) {
        if (payload.kind !== COMMAND_SEARCH_EVIDENCE_KIND) continue;
        const { execution, call } = payload.receipt;
        if (execution.status === "failed") {
          trace.diagnostics.push(execution.error);
        } else if (execution.observation.kind === "directory.search.content") {
          const { exitCode, signal, stderr } = execution.observation;
          if (stderr !== "" || signal !== null) {
            trace.diagnostics.push({ operation: call.operation, exitCode, signal, stderr });
          }
        }
      }
      const completed = modelSearchCompletion(domain);
      trace.stoppedAt = completed ? "completed" : "incomplete";
      return {
        ...report,
        status: completed ? (domain.resolution === "matched" ? "matches" : "not_found") : "incomplete",
        model: { ...domain.modelMetadata, packageRef: l2Model.packagePath },
        matches: domain.matchedLines.map(line => ({
          file: join(directory.path, line.relPath), line: line.lineNumber,
          text: line.lineText + (line.matchedLineHasTrailingLF === true ? "\n" : ""),
        })),
        coverage: domain.coverage,
        reasons: completed || domain.coverage !== "complete" ? domain.reasons
          : [...domain.reasons, "MODEL_TERMINAL_OR_EXACT_RG_EVIDENCE_MISSING"],
      };
    } finally {
      await sandbox.cleanup();
    }
  } catch (error) {
    return reject(error.code ?? "MODEL_SEARCH_FAILED", error.message ?? String(error));
  }
}
