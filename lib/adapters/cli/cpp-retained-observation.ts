import { execFile, spawn } from "node:child_process";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { isDeepStrictEqual, promisify } from "node:util";

const sourceLimit = 256 * 1024;
const astLimit = 8 * 1024 * 1024;
const diagnosticLimit = 64 * 1024;
const timeLimit = 5000;
const nodeLimit = 16_384;
const depthLimit = 128;
const candidateLimit = 128;
const toolchainRoot = /^\/(?:Applications\/Xcode\.app\/Contents\/Developer\/Toolchains\/XcodeDefault\.xctoolchain|Library\/Developer\/CommandLineTools)\/usr$/u;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const execute = promisify(execFile);
const compilerArguments = ["--no-default-config", "-x", "c++", "-std=c++20", "-fno-color-diagnostics", "-nostdinc", "-nostdinc++",
  "-fno-modules", "-fno-implicit-modules", "-fno-implicit-module-maps", "-fsyntax-only", "-Xclang", "-ast-dump=json", "-"];

type SourcePoint = {
  offset?: number;
  tokLen?: number;
  file?: string;
  includedFrom?: unknown;
  expansionLoc?: unknown;
  spellingLoc?: unknown;
  presumedFile?: unknown;
  presumedLine?: unknown;
};
export type CppAstNode = {
  id?: string;
  kind?: string;
  name?: string;
  loc?: SourcePoint;
  range?: { begin?: SourcePoint; end?: SourcePoint };
  isImplicit?: boolean;
  explicitlyDeleted?: boolean;
  explicitlyDefaulted?: string;
  storageClass?: string;
  castKind?: string;
  opcode?: string;
  value?: string;
  hasInit?: boolean;
  hasVar?: boolean;
  type?: { qualType?: string; desugaredQualType?: string };
  inner?: CppAstNode[];
  referencedDecl?: { id?: string; kind?: string };
};
export type CppSourceSpan = {
  startByte: number;
  endByte: number;
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
};
export type CppFunctionObservation = {
  ref: string;
  name: string;
  owner: string[];
  nameSpan: CppSourceSpan;
  declarationSpan: CppSourceSpan;
  hasBody: boolean | null;
};
export type CppDeclarationInventory = { candidates: CppFunctionObservation[]; closed: boolean; boundaries: string[] };
type ObservationScope = "declaration" | "direct-call";

export function cppAstContainsNodeAt(node: CppAstNode, specimen: CppAstNode, offset: number): boolean {
  if ((node.loc ?? node.range?.begin)?.offset === offset && node.id === specimen.id && isDeepStrictEqual(node, specimen)) return true;
  return (node.inner ?? []).some(child => cppAstContainsNodeAt(child, specimen, offset));
}

function forbiddenLocation(point: SourcePoint) {
  return (point.file !== undefined && point.file !== "<stdin>") || point.includedFrom !== undefined
    || point.expansionLoc !== undefined || point.spellingLoc !== undefined || point.presumedFile !== undefined
    || point.presumedLine !== undefined;
}

export function cppSourceSpan(bytes: Buffer, begin?: SourcePoint, end?: SourcePoint): CppSourceSpan | null {
  const startByte = begin?.offset ?? -1;
  const endOffset = end?.offset ?? -1;
  const tokenLength = end?.tokLen ?? 0;
  const endByte = endOffset + tokenLength;
  if (!begin || !end || forbiddenLocation(begin) || forbiddenLocation(end)
    || !Number.isSafeInteger(startByte) || !Number.isSafeInteger(endOffset) || !Number.isSafeInteger(tokenLength)
    || tokenLength < 1 || startByte < 0 || endOffset < startByte || endByte > bytes.length) return null;
  const coordinates = (offset: number) => {
    const lines = utf8.decode(bytes.subarray(0, offset)).split("\n");
    return [lines.length, Array.from(lines.at(-1)!).length + 1] as const;
  };
  const [startLine, startColumn] = coordinates(startByte);
  const [endLine, endColumn] = coordinates(endByte);
  return { startByte, endByte, startLine, startColumn, endLine, endColumn };
}

export function cppAnchorByte(bytes: Buffer, { line, column }: { line: number; column: number }): number | null {
  let start = 0;
  for (let row = 1; row < line; row++) {
    const end = bytes.indexOf(10, start);
    if (end === -1) return null;
    start = end + 1;
  }
  const newline = bytes.indexOf(10, start);
  const end = newline === -1 ? bytes.length : newline;
  const characters = Array.from(bytes.toString("utf8", start, end));
  if (column > characters.length) return null;
  return start + Buffer.byteLength(characters.slice(0, column - 1).join(""));
}

function inventory(node: CppAstNode, bytes: Buffer, scope: ObservationScope): CppDeclarationInventory | { reason: string } {
  const candidates: CppFunctionObservation[] = [];
  const boundaries = new Set<string>();
  const isIdentifier = scope === "direct-call" ? isCppSourceIdentifier : isCppQueryIdentifier;
  const prototypeEnd = scope === "direct-call"
    ? /^(?:[ \t\r\n\v\f]|\/\*(?:[^*]|\*(?!\/))*\*\/|\/\/[^\n]*\n)*;/u
    : /^[ \t\r\n\v\f]*;/u;
  const backlog = [{ node, depth: 0 }];
  let visited = 0;
  let stdinObserved = false;
  while (backlog.length > 0) {
    const current = backlog.pop()!;
    if (++visited > nodeLimit || current.depth > depthLimit) return { reason: "CPP_AST_BUDGET" };
    const { loc, range, inner } = current.node;
    for (const point of [loc, range?.begin, range?.end]) {
      if (!point) continue;
      if (point.file === "<stdin>") stdinObserved = true;
      if (forbiddenLocation(point)) boundaries.add("CPP_LOCATION_OUTSIDE_TRANSLATION_UNIT");
    }
    for (const child of inner ?? []) backlog.push({ node: child, depth: current.depth + 1 });
  }
  if (boundaries.size > 0) return { candidates, closed: false, boundaries: [...boundaries] };

  function visitDeclarations(nodes: readonly CppAstNode[], owner: string[]) {
    for (const declaration of nodes) {
      if (declaration.isImplicit === true && declaration.loc?.offset === undefined) continue;
      if (declaration.kind === "NamespaceDecl" && typeof declaration.name === "string") {
        boundaries.add("CPP_NAMESPACE_OUTSIDE_SLICE");
        visitDeclarations(declaration.inner ?? [], [...owner, declaration.name]);
        continue;
      }
      if (declaration.kind !== "FunctionDecl" || typeof declaration.name !== "string" || !isIdentifier(declaration.name)) {
        boundaries.add("CPP_DECLARATION_OUTSIDE_SLICE");
        continue;
      }
      const nameSpan = stdinObserved ? cppSourceSpan(bytes, declaration.loc, declaration.loc) : null;
      const declarationSpan = stdinObserved ? cppSourceSpan(bytes, declaration.range?.begin, declaration.range?.end) : null;
      if (!nameSpan || !declarationSpan || nameSpan.startByte < declarationSpan.startByte || nameSpan.endByte > declarationSpan.endByte
        || !bytes.subarray(nameSpan.startByte, nameSpan.endByte).equals(Buffer.from(declaration.name))) {
        boundaries.add("CPP_SOURCE_LOCATION_UNVERIFIED");
        continue;
      }
      const children = declaration.inner ?? [];
      const plain = !declaration.explicitlyDeleted && !declaration.explicitlyDefaulted
        && children.every(child => child.kind === "ParmVarDecl" || child.kind === "CompoundStmt");
      const bodies = children.filter(child => child.kind === "CompoundStmt").length;
      const prototype = bodies === 0 && prototypeEnd.test(bytes.subarray(declarationSpan.endByte).toString("utf8"));
      const hasBody = plain && (bodies === 1 || prototype) ? bodies === 1 : null;
      if (hasBody === null) boundaries.add("CPP_FUNCTION_FORM_UNSUPPORTED");
      candidates.push({ ref: `decl@${nameSpan.startByte}`, name: declaration.name, owner, nameSpan, declarationSpan, hasBody });
    }
  }
  visitDeclarations(node.inner ?? [], []);
  if (candidates.length > candidateLimit) return { reason: "CPP_CANDIDATE_BUDGET" };
  const names = candidates.map(candidate => JSON.stringify([...candidate.owner, candidate.name]));
  if (new Set(names).size !== names.length) boundaries.add("CPP_REDECLARATION_OR_OVERLOAD");
  return { candidates, closed: boundaries.size === 0, boundaries: [...boundaries] };
}

export function isCppQueryIdentifier(value: string) {
  return /^[A-Za-z_][A-Za-z_0-9]*$/u.test(value);
}

export function isCppSourceIdentifier(value: string) {
  return /^[_\p{XID_Start}][_\p{XID_Continue}]*$/u.test(value);
}

function compilerProcess(argv: string[], bytes: Buffer, cwd: string, env: NodeJS.ProcessEnv) {
  return new Promise<{ stdout: Buffer; stderr: string; exit: number | null; signal: NodeJS.Signals | null; error: string | null }>(resolveResult => {
    const child = spawn(argv[0]!, argv.slice(1), { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    const output: Buffer[] = [];
    const diagnostics: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let error: string | null = null;
    let stdinClosed = false;
    function stop(reason: string) {
      if (error !== null) return;
      error = reason;
      child.kill("SIGKILL");
    }
    const timeout = setTimeout(() => stop("CPP_COMPILER_TIMEOUT"), timeLimit);
    child.on("error", () => stop("CPP_COMPILER_CONFINEMENT_UNAVAILABLE"));
    child.stdout.on("error", () => stop("CPP_COMPILER_STDOUT_FAILED"));
    child.stderr.on("error", () => stop("CPP_COMPILER_STDERR_FAILED"));
    child.stdin.on("error", () => stop("CPP_COMPILER_STDIN_FAILED"));
    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > astLimit) stop("CPP_COMPILER_STDOUT_LIMIT");
      else output.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderrBytes += chunk.length;
      if (stderrBytes > diagnosticLimit) stop("CPP_COMPILER_STDERR_LIMIT");
      else diagnostics.push(chunk);
    });
    child.stdin.end(bytes, () => { stdinClosed = child.stdin.writableFinished; });
    child.on("close", (exit, signal) => {
      clearTimeout(timeout);
      resolveResult({ stdout: Buffer.concat(output), stderr: Buffer.concat(diagnostics).toString("utf8"), exit, signal,
        error: error ?? (!stdinClosed ? "CPP_COMPILER_STDIN_FAILED" : null) });
    });
  });
}

export async function observeCppBytes(bytes: Buffer, scope: ObservationScope) {
  const reject = (reason: string) => ({ status: "incomplete" as const, reason, compiler: null });
  if (bytes.length > sourceLimit) return reject("CPP_SOURCE_BYTE_LIMIT");
  let source: string;
  try {
    source = utf8.decode(bytes);
  } catch {
    return reject("CPP_SOURCE_UTF8_INVALID");
  }
  if (/\r(?!\n)/u.test(source)) return reject("CPP_SOURCE_LINE_ENDING_UNSUPPORTED");
  const preflight = source.replace(/\\[ \t\v\f]*\r?\n/gu, "");
  if (/#|%:|\?\?=|\\[uU]|\b(?:_Pragma|__pragma|import|module)\b/u.test(preflight)) return reject("CPP_PREPROCESSING_OUTSIDE_SLICE");
  if (process.platform !== "darwin") return reject("CPP_COMPILER_CONFINEMENT_UNAVAILABLE");
  const scratch = await realpath(await mkdtemp(join(tmpdir(), "nn-cpp-clang-")));
  const env = { PATH: "/usr/bin:/bin", LC_ALL: "C", TMPDIR: scratch };
  try {
    const discovery = await execute("/usr/bin/xcrun", ["--find", "clang++"], { cwd: scratch, env, timeout: timeLimit, maxBuffer: 8192 });
    const driver = discovery.stdout.trim();
    const executable = await realpath(driver);
    const toolchain = dirname(dirname(executable));
    if (!toolchainRoot.test(toolchain) || basename(driver) !== "clang++" || dirname(driver) !== join(toolchain, "bin")) {
      return reject("CPP_COMPILER_CONFINEMENT_UNAVAILABLE");
    }
    const allowedPaths = [toolchain, "/System", "/usr/lib", "/dev", scratch].map(path => `(subpath ${JSON.stringify(path)})`).join(" ");
    const confinement = `(version 1) (allow default) (deny file-read-data) (allow file-read-data ${allowedPaths} (literal "/"))`
      + ` (deny network*) (deny file-write* (require-not (subpath ${JSON.stringify(scratch)})))`;
    const invoke = (args: string[]) => ["/usr/bin/sandbox-exec", "-p", confinement, driver, ...args];
    const [versionCommand, ...versionArguments] = invoke(["--version"]);
    const version = await execute(versionCommand!, versionArguments, { cwd: scratch, env, timeout: timeLimit, maxBuffer: 8192 });
    const argv = invoke(compilerArguments);
    const result = await compilerProcess(argv, bytes, scratch, env);
    const versionLines = version.stdout.split("\n");
    const target = versionLines.find(line => line.startsWith("Target: "))?.slice("Target: ".length);
    const compiler = { argv, executable, arguments: compilerArguments, target, version: versionLines[0], exit: result.exit, signal: result.signal,
      stdoutBytes: result.stdout.length, stderr: result.stderr };
    if (result.error || result.exit !== 0 || result.signal !== null) {
      return { status: "incomplete" as const, reason: result.error ?? "CPP_COMPILER_REJECTED_SOURCE", compiler };
    }
    if (/warning:[^\n]*\[-W(?:unknown|ignored)-attributes\]/u.test(result.stderr)) {
      return { status: "incomplete" as const, reason: "CPP_ATTRIBUTES_OUTSIDE_SLICE", compiler };
    }
    try {
      const ast = JSON.parse(utf8.decode(result.stdout)) as CppAstNode;
      if (ast.kind !== "TranslationUnitDecl" || !Array.isArray(ast.inner)) throw new TypeError("missing translation unit");
      const collected = inventory(ast, bytes, scope);
      return "reason" in collected ? { status: "incomplete" as const, reason: collected.reason, compiler }
        : { status: "observed" as const, inventory: collected, ast, compiler };
    } catch {
      return { status: "incomplete" as const, reason: "CPP_COMPILER_AST_INVALID", compiler };
    }
  } catch {
    return reject("CPP_COMPILER_CONFINEMENT_UNAVAILABLE");
  } finally {
    await rm(scratch, { force: true, recursive: true });
  }
}

export async function readCppSource(repo: string, file: string, scope: ObservationScope,
  inspect: (source: { inventory: CppDeclarationInventory; ast: CppAstNode; bytes: Buffer; receipt: string }) => void) {
  const reads: ({ file: string; receipt: string; bytesRead: number; complete: boolean; identity: object }
    | { file: string; receipt: string; complete: false; executorInvoked: boolean; error: { code: string; stage: string } })[] = [];
  const incomplete = (reason: string, stoppedAt: string, compiler: Awaited<ReturnType<typeof observeCppBytes>>["compiler"] = null) =>
    ({ status: "incomplete" as const, reason, stoppedAt, reads, compiler });
  const physicalRepo = await realpath(repo).catch(() => null);
  if (physicalRepo === null) return incomplete("CPP_REPOSITORY_UNAVAILABLE", "source_binding");
  const { createReadOnlyCliFilesystemSandbox, DEFAULT_READ_ONLY_SESSION_ID } = await import("./filesystem-sandbox.js");
  const sandbox = await createReadOnlyCliFilesystemSandbox({ root: physicalRepo });
  try {
    const session = sandbox.bindSession(DEFAULT_READ_ONLY_SESSION_ID);
    const ref = await sandbox.bindFile(session, file);
    const configured = resolve(physicalRepo, file);
    if (ref.absolutePath !== configured) return incomplete("CPP_SOURCE_SYMLINK_SCOPE", "source_binding");
    const read = async () => {
      const { execution } = await sandbox.execute({ operation: "file.read", parameters: { ref, offset: 0, length: sourceLimit } });
      if (execution.status === "failed") {
        reads.push({ file, receipt: execution.runId, complete: false, executorInvoked: execution.executorInvoked,
          error: { code: execution.error.code, stage: execution.error.stage } });
        return { ok: false as const, reason: execution.error.code };
      }
      const observed = execution.observation;
      if (observed.kind !== "file.read") return { ok: false as const, reason: "CPP_SOURCE_RECEIPT_MISMATCH" };
      const complete = observed.end_observed && observed.bytesRead === observed.size;
      reads.push({ file, receipt: execution.runId, bytesRead: observed.bytesRead, complete, identity: observed.identity });
      return { ok: true as const, complete, bytes: Buffer.from(observed.bytes, "base64"), receipt: execution.runId, identity: observed.identity };
    };
    const initial = await read();
    if (!initial.ok || !initial.complete) return incomplete(initial.ok ? "CPP_SOURCE_BYTE_LIMIT" : initial.reason, "source_read");
    let observed: Awaited<ReturnType<typeof observeCppBytes>>;
    try {
      observed = await observeCppBytes(initial.bytes, scope);
    } catch {
      return incomplete("CPP_SOURCE_OBSERVATION_FAILED", "parse");
    }
    if (observed.status !== "observed") return incomplete(observed.reason, "parse", observed.compiler);
    inspect({ inventory: observed.inventory, ast: observed.ast, bytes: initial.bytes, receipt: initial.receipt });
    const latest = await read();
    if (!latest.ok || !latest.complete || !latest.bytes.equals(initial.bytes) || !isDeepStrictEqual(latest.identity, initial.identity)
      || !await realpath(configured).then(path => path === ref.absolutePath, () => false)
      || !await realpath(repo).then(path => path === physicalRepo, () => false)) {
      return incomplete("SOURCE_NOT_CURRENT", "source_freshness", observed.compiler);
    }
    return { status: observed.status, inventory: observed.inventory, compiler: observed.compiler, reads };
  } catch (error) {
    return incomplete((error as NodeJS.ErrnoException)?.code ?? "CPP_SOURCE_OBSERVATION_FAILED", "source_binding");
  } finally {
    await sandbox.cleanup();
  }
}
