import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, promisify } from "node:util";
import { createReadOnlyCliFilesystemSandbox, DEFAULT_READ_ONLY_SESSION_ID } from "./filesystem-sandbox.js";

type Span = { startByte: number; endByte: number };
export type SwiftToken = { name: string; spelling: string; span: Span };
export type SwiftCall = { callee: SwiftToken | null; expression: Span; labels: string[] };
export type SwiftEvent = { token: SwiftToken; expression: Span; role: "read" | "initialize" | "assign" };
export type SwiftFunction = {
  token: SwiftToken; declaration: Span; body: Span; labels: string[];
  calls: SwiftCall[]; openCallCoverage: boolean; events: SwiftEvent[]; valueBarriers: number[];
};
type Inventory = { functions: SwiftFunction[]; barriers: string[] };
type Position = { line: number; column: number };
type CompilerResult = { output: string; receipt: ProcessReceipt };
type ProcessReceipt = { argv: string[]; exit: number | null; signal: NodeJS.Signals | null; stderr: string; error: string | null };

const exec = promisify(execFile);
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const sourceLimit = 256 * 1024;
const timeout = 30_000;
const maximumOutput = 4 * 1024 * 1024;
const observer = fileURLToPath(new URL("../../bin/nn-code-swift-syntax", import.meta.url));

export function projectSwiftSpan(bytes: Buffer, span: Span) {
  function position(offset: number) {
    const lines = utf8.decode(bytes.subarray(0, offset)).split("\n");
    return [lines.length, Array.from(lines.at(-1)!).length + 1] as const;
  }
  const [startLine, startColumn] = position(span.startByte);
  const [endLine, endColumn] = position(span.endByte);
  return { ...span, startLine, startColumn, endLine, endColumn };
}

export function swiftAnchor(bytes: Buffer, { line, column }: Position, byteColumn = false) {
  let start = 0;
  for (let row = 1; row < line; row++) {
    const end = bytes.indexOf(10, start);
    if (end < 0) return null;
    start = end + 1;
  }
  const newline = bytes.indexOf(10, start);
  const lineEnd = newline < 0 ? bytes.length : newline;
  if (byteColumn) return column > 0 && start + column - 1 < lineEnd ? start + column - 1 : null;
  const characters = Array.from(utf8.decode(bytes.subarray(start, lineEnd)));
  return column > 0 && column <= characters.length ? start + Buffer.byteLength(characters.slice(0, column - 1).join("")) : null;
}

function runProcess(argv: string[], bytes: Buffer, cwd: string, env: NodeJS.ProcessEnv): Promise<CompilerResult> {
  return new Promise(done => {
    const child = execFile(argv[0]!, argv.slice(1), { cwd, env, timeout, maxBuffer: maximumOutput, encoding: "utf8" },
      (error, output, stderr) => {
        const code = error?.code;
        done({ output, receipt: { argv, exit: typeof code === "number" ? code : error ? null : 0,
          signal: error?.signal ?? null, stderr, error: error && typeof code !== "number" ? String(code ?? error.message) : null } });
      });
    child.stdin?.on("error", () => {});
    child.stdin?.end(bytes);
  });
}

async function swiftCompiler(bytes: Buffer, prepareCache = false): Promise<CompilerResult> {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), "nn-swift-query-")));
  const env = { PATH: "/usr/bin:/bin", LC_ALL: "C", TMPDIR: scratch };
  try {
    const paths = await Promise.all([["--find", "swift-frontend"], ["--show-sdk-path"]].map(async args => {
      const { stdout } = await exec("/usr/bin/xcrun", args, { cwd: scratch, env, timeout, maxBuffer: 8192 });
      return realpath(stdout.trim());
    }));
    const [frontend, sdk] = paths as [string, string];
    const toolchain = dirname(dirname(frontend));
    const developer = dirname(dirname(dirname(toolchain)));
    if (!/^\/Applications\/Xcode[^/]*\.app\/Contents\/Developer$/u.test(developer)
      || frontend !== join(developer, "Toolchains/XcodeDefault.xctoolchain/usr/bin/swift-frontend")
      || !sdk.startsWith(join(developer, "Platforms/MacOSX.platform/Developer/SDKs") + "/")) {
      throw new Error("unrecognized Xcode toolchain");
    }
    // Clang modules record their absolute cache path. Only seed at the final
    // installation path, and keep query source out of the writable cache.
    const installedCache = resolve(dirname(observer), "../swift-query-sdk-cache");
    const marker = join(installedCache, "ready.json");
    const signature = JSON.stringify([installedCache, frontend, sdk,
      (await stat(frontend)).mtimeMs, (await stat(sdk)).mtimeMs]);
    let cache = scratch;
    if (prepareCache) await mkdir(installedCache, { recursive: true, mode: 0o700 });
    const cacheAtInstallPath = await realpath(installedCache).catch(() => null) === installedCache;
    const ready = cacheAtInstallPath && await readFile(marker, "utf8").catch(() => null) === signature;
    if (prepareCache && !cacheAtInstallPath) throw new Error("invalid Swift compiler cache installation path");
    if (ready || prepareCache) cache = installedCache;
    const readable = [toolchain, sdk, "/System", "/usr/lib", "/dev", scratch, cache]
      .map(path => `(subpath ${JSON.stringify(path)})`).join(" ");
    const writable = prepareCache && !ready ? `(require-any (subpath ${JSON.stringify(scratch)}) (subpath ${JSON.stringify(cache)}))`
      : `(subpath ${JSON.stringify(scratch)})`;
    const profile = `(version 1) (allow default) (deny file-read-data) (allow file-read-data ${readable} (literal "/"))`
      + ` (deny network*) (deny process-fork) (deny process-exec (require-not (literal ${JSON.stringify(frontend)})))`
      + ` (deny file-write* (require-not ${writable}))`;
    const result = await runProcess(["/usr/bin/sandbox-exec", "-p", profile, frontend, "-dump-ast", "-sdk", sdk,
      "-module-cache-path", cache, "-module-name", "NNQuery", "-"], bytes, scratch, env);
    if (prepareCache && !ready && result.receipt.exit === 0 && result.output.startsWith('(source_file "<stdin>"')) {
      await writeFile(marker, signature, { mode: 0o600 });
    }
    return result;
  } catch (error) {
    return { output: "", receipt: { argv: [], exit: null, signal: null, stderr: "", error: String(error) } };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

export async function prepareSwiftQueryCompilerCache() {
  const { output, receipt } = await swiftCompiler(Buffer.from("func nnCodeSDKSeed() -> Int { return 1 }\n"), true);
  if (receipt.exit !== 0 || !output.startsWith('(source_file "<stdin>"')) {
    throw new Error(`Swift query SDK cache preparation failed: ${receipt.error ?? receipt.stderr}`);
  }
}

function unique<T>(rows: readonly T[], equals: (a: T, b: T) => boolean) {
  const first = rows[0];
  return first !== undefined && rows.every(row => equals(first, row)) ? first : null;
}

function indexCompilerEvidence(bytes: Buffer, output: string) {
  type Binding = { offset: number; type: string; directCall: boolean };
  const references = new Map<number, Binding[]>();
  const integers = new Set<number>();
  const ancestors: { indentation: number; kind: string }[] = [];
  const nestedCallables = new Set(["closure_expr", "autoclosure_expr", "accessor_decl", "constructor_decl", "destructor_decl", "subscript_decl"]);
  const coordinate = (line: string, column: string) => swiftAnchor(bytes, { line: Number(line), column: Number(column) }, true);
  for (const line of output.split("\n")) {
    const syntax = /^( *)\((?:(?:original_init|processed_init)=)?([a-z_][a-z_0-9]*)\b/u.exec(line);
    if (syntax) {
      const indentation = syntax[1]!.length;
      while (ancestors.length && ancestors.at(-1)!.indentation >= indentation) ancestors.pop();
    }
    const ref = /^\s*\(declref_expr type="([^"]+)" location=<stdin>:(\d+):(\d+) .*?\bdecl="NNQuery\.\(file\)\.[^"]+@<stdin>:(\d+):(\d+)"/u.exec(line);
    if (ref) {
      const location = coordinate(ref[2]!, ref[3]!);
      const target = coordinate(ref[4]!, ref[5]!);
      if (location !== null && target !== null) {
        const matches = references.get(location) ?? [];
        const directCall = ancestors.at(-1)?.kind === "call_expr"
          && !ancestors.some(frame => nestedCallables.has(frame.kind));
        matches.push({ offset: target, type: ref[1]!, directCall });
        references.set(location, matches);
      }
    }
    const local = /^\s*\(var_decl\b.*? range=\[<stdin>:(\d+):(\d+) [^\]]+\].*?\binterface_type="Int".*?\breadImpl=stored\b/u.exec(line);
    if (local) {
      const offset = coordinate(local[1]!, local[2]!);
      if (offset !== null) integers.add(offset);
    }
    if (syntax) ancestors.push({ indentation: syntax[1]!.length, kind: syntax[2]! });
  }
  const reference = (offset: number) => unique(references.get(offset) ?? [], (a, b) =>
    a.offset === b.offset && a.type === b.type && a.directCall === b.directCall);
  return { reference, integers };
}

type SwiftProof = ReturnType<typeof indexCompilerEvidence>;
export type SwiftSource = {
  bytes: Buffer;
  receipt: string;
  inventory: Inventory;
  proof: () => Promise<{ verified: SwiftProof | null; reason: string | null }>;
};

export async function withSwiftSource<T>(repo: string, file: string, inspect: (source: SwiftSource) => Promise<T>) {
  const reads: object[] = [];
  let parser: ProcessReceipt | null = null;
  let compiler: ProcessReceipt | null = null;
  const stop = (reason: string, stoppedAt: string) => ({ reason, stoppedAt, reads, parser, compiler, result: null });
  const root = await realpath(repo).catch(() => null);
  if (!root) return stop("SWIFT_REPOSITORY_UNAVAILABLE", "source_binding");
  const sandbox = await createReadOnlyCliFilesystemSandbox({ root });
  try {
    const session = sandbox.bindSession(DEFAULT_READ_ONLY_SESSION_ID);
    const ref = await sandbox.bindFile(session, file);
    const configured = resolve(root, file);
    if (ref.absolutePath !== configured) return stop("SWIFT_SOURCE_SYMLINK_SCOPE", "source_binding");
    const read = async () => {
      const { execution } = await sandbox.execute({ operation: "file.read", parameters: { ref, offset: 0, length: sourceLimit } });
      if (execution.status === "failed") {
        reads.push({ file, receipt: execution.runId, complete: false, error: execution.error });
        return { reason: execution.error.code } as const;
      }
      const observed = execution.observation;
      if (observed.kind !== "file.read") return { reason: "SWIFT_READ_RECEIPT_MISMATCH" } as const;
      const complete = observed.end_observed && observed.bytesRead === observed.size;
      reads.push({ file, receipt: execution.runId, bytesRead: observed.bytesRead, complete, identity: observed.identity });
      return complete ? { bytes: Buffer.from(observed.bytes, "base64"), identity: observed.identity, receipt: execution.runId }
        : { reason: "SWIFT_SOURCE_BYTE_LIMIT" } as const;
    };
    const initial = await read();
    if ("reason" in initial) return stop(initial.reason!, "source_read");
    if (initial.bytes[0] === 0xef && initial.bytes[1] === 0xbb && initial.bytes[2] === 0xbf) {
      return stop("SWIFT_SOURCE_BOM_UNSUPPORTED", "source_read");
    }
    try { utf8.decode(initial.bytes); } catch { return stop("SWIFT_SOURCE_UTF8_INVALID", "source_read"); }
    const observed = await runProcess([observer], initial.bytes, dirname(observer), { PATH: "/usr/bin:/bin", LC_ALL: "C" });
    parser = observed.receipt;
    if (parser.exit !== 0) return stop("SWIFT_SYNTAX_OBSERVER_FAILED", "syntax");
    let inventory: Inventory;
    try { inventory = JSON.parse(observed.output) as Inventory; } catch { return stop("SWIFT_SYNTAX_RECEIPT_INVALID", "syntax"); }
    const candidateCount = inventory.functions.reduce((n, item) => n + item.calls.length + item.events.length + 1, 0);
    if (candidateCount > 512) return stop("SWIFT_CANDIDATE_LIMIT", "syntax");
    let cached: ReturnType<SwiftSource["proof"]> | undefined;
    const proof = () => cached ??= swiftCompiler(initial.bytes).then(({ output, receipt }) => {
      compiler = receipt;
      const unavailable = receipt.exit === null || receipt.stderr.startsWith("sandbox-exec:");
      return receipt.exit === 0 && output.startsWith('(source_file "<stdin>"')
        ? { verified: indexCompilerEvidence(initial.bytes, output), reason: null }
        : { verified: null, reason: unavailable ? "SWIFT_COMPILER_UNAVAILABLE" : "SWIFT_COMPILER_REJECTED_SOURCE" };
    });
    const result = await inspect({ bytes: initial.bytes, receipt: initial.receipt, inventory, proof });
    const latest = await read();
    if ("reason" in latest || !latest.bytes.equals(initial.bytes) || !isDeepStrictEqual(latest.identity, initial.identity)
      || !await realpath(configured).then(path => path === ref.absolutePath, () => false)
      || !await realpath(repo).then(path => path === root, () => false)) {
      return stop("SOURCE_NOT_CURRENT", "source_freshness");
    }
    return { reason: null, stoppedAt: "terminal", reads, parser, compiler, result };
  } catch (error) {
    return stop((error as NodeJS.ErrnoException).code ?? "SWIFT_SOURCE_OBSERVATION_FAILED", "source_binding");
  } finally {
    await sandbox.cleanup();
  }
}
