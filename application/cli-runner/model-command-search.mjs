import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { loadCliHybridSearchModel, runCliCommandSearchGoal } from "../../dist/cli-command-search.js";
import { COMMAND_SEARCH_EVIDENCE_KIND } from "../../dist/adapters/cli/command-search-contract.js";
import { loadLiteralSearchModel, runUnifiedLiteralSearch } from "../../dist/adapters/cli/unified-literal-search.js";
import { UNIFIED_MODEL_PACKAGE_SCHEMA } from "../../dist/training/unified-model-package.js";
import {
  createReadOnlyCliFilesystemSandbox,
  DEFAULT_READ_ONLY_SESSION_ID,
} from "../../dist/adapters/cli/filesystem-sandbox.js";

const searchOptions = new Set([
  "--repo", "--scope", "--model-package", "--handwired-root", "--pattern", "--fixed-strings",
  "--case-sensitive", "--compact", "--no-log", "--no-model", "--stdout-byte-grant",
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
    return reject("MODEL_SEARCH_REQUEST_REQUIRED", "provide one scope and one --fixed-strings pattern");
  }
  const grants = args.many("--stdout-byte-grant");
  const stdoutByteGrant = grants.length === 1 && /^\d+,\d+$/.test(grants[0]) ? grants[0].split(",").map(Number) : undefined;
  if (grants.length > 0 && (!stdoutByteGrant || !stdoutByteGrant.every(Number.isSafeInteger)
    || stdoutByteGrant[0] < 1 || stdoutByteGrant[1] <= stdoutByteGrant[0])) {
    return reject("MODEL_SEARCH_GRANT_INVALID", "provide an increasing pair of stdout byte limits");
  }
  try {
    trace.stoppedAt = "model_load";
    const handwiredRoot = args.one("--handwired-root");
    const packageSchema = JSON.parse(await readFile(resolve(packagePath), "utf8")).schema;
    if (packageSchema === UNIFIED_MODEL_PACKAGE_SCHEMA) {
      trace.backend = "cli.literal-search.unified-64";
      const model = await loadLiteralSearchModel(resolve(packagePath));
      trace.stoppedAt = "scope_binding";
      const sandbox = await createReadOnlyCliFilesystemSandbox({ root, allowReadOnlySearch: true, ripgrepOnly: true });
      try {
        const session = sandbox.bindSession(DEFAULT_READ_ONLY_SESSION_ID);
        let directory;
        let exactFile;
        try {
          directory = await sandbox.bindDirectory(session, scopes[0]);
        } catch (error) {
          if (error?.code !== "NOT_DIRECTORY") throw error;
          exactFile = await sandbox.bindFile(session, scopes[0]);
          if (exactFile.absolutePath !== resolve(root, scopes[0])) {
            return reject("FILE_SEARCH_SYMLINK_SCOPE", "the explicit file path must not traverse a symlink");
          }
          directory = await sandbox.bindDirectory(session, dirname(scopes[0]));
        }
        trace.stoppedAt = "inference";
        const result = await runUnifiedLiteralSearch({ model, sandbox, session, directory, exactFile, queryLiteral: patterns[0], stdoutByteGrant });
        trace.steps = result.steps;
        trace.commands = result.commands;
        if (result.receipt?.execution.status === "failed") {
          trace.diagnostics.push(result.receipt.execution.error);
        } else if (result.receipt?.execution.status === "succeeded") {
          const observation = result.receipt.execution.observation;
          if (observation.stderr !== "" || observation.signal !== null) {
            trace.diagnostics.push({ exitCode: observation.exitCode, signal: observation.signal, stderr: observation.stderr });
          }
        }
        trace.stoppedAt = result.status === "incomplete" ? "incomplete" : "completed";
        const rgMatches = result.rgMatches ?? [];
        const exactPath = exactFile === undefined ? null : relative(root, exactFile.absolutePath);
        return {
          ...report, status: result.status, coverage: result.coverage, reasons: result.reasons,
          rootFact: result.rootFact, terminalAction: result.terminalAction,
          model: { ...result.modelMetadata, packageRef: model.binding.packageRef },
          rgMatches,
          matches: rgMatches.map(match => ({
            file: exactPath ?? (match.path.text === undefined ? null : join(directory.path, match.path.text)),
            line: match.line_number,
            text: match.lines.text ?? null,
            ...(match.path.bytes === undefined ? {} : { fileBytes: match.path.bytes }),
            ...(match.lines.bytes === undefined ? {} : { textBytes: match.lines.bytes }),
          })),
        };
      } finally {
        await sandbox.cleanup();
      }
    }
    if (packageSchema !== "cli.hybrid-package.v1" || stdoutByteGrant !== undefined) {
      return reject("MODEL_INCOMPATIBLE", `unsupported search package schema ${String(packageSchema)}`);
    }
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
