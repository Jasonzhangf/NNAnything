import { spawn } from "node:child_process";
import { accessSync, readdirSync, statSync } from "node:fs";
import { basename, delimiter, isAbsolute, join, relative, resolve } from "node:path";

/**
 * Command-level recursive directory search executor for the SC product
 * integration slice. It owns the fs PATH probe, ripgrep/grep/find argument
 * construction, streaming process capture, incremental cross-chunk parsing
 * and exit-code coverage classification. It never generates shell text and
 * never reads outside the physical directory passed by the sandbox.
 */

export type CommandSearchFileFilter = Readonly<{
  exactBasename?: string;
  suffix?: string;
}>;

export type CommandSearchIgnorePolicy = "no_ignore" | "respect_vcs_ignore" | "ripgrep_default";

export type CommandSearchLimits = Readonly<{
  maxStdoutBytes?: number;
  maxDepth?: number;
  timeoutMs?: number;
}>;

export type CliCommandFileFilter = CommandSearchFileFilter;
export type CliCommandIgnorePolicy = CommandSearchIgnorePolicy;
export type CliCommandSearchLimits = CommandSearchLimits;

export type CommandSearchTool =
  | "rg"
  | "rg_files"
  | "grep_bsd"
  | "grep_gnu"
  | "find_P";

export type CommandMatchedLineRecord = Readonly<{
  relPath: string;
  lineNumber: number;
  lineByteLength: number;
  lineText: string;
  matchedLineHasTrailingLF: boolean | "unobservable_in_grep_stream";
}>;

type RgPayload = Readonly<{ text: string }> | Readonly<{ bytes: string }>;

export type RgMatchRecord = Readonly<{
  path: RgPayload;
  lines: RgPayload;
  line_number: number;
  absolute_offset: number;
  submatches: readonly Readonly<{ match: RgPayload; start: number; end: number }>[];
}>;

export type CommandSpawnLedgerEntry = Readonly<{
  purpose: "search_command" | "probe_grep_version";
  toolUsed?: CommandSearchTool;
  cmd: string;
  args: readonly string[];
  cwd?: string;
  exitCode: number | null;
  stdoutBytesRead?: number;
  stdoutChunkCount?: number;
  crossChunkRecordSplits?: number;
  unterminatedRemainderBytes?: number;
}>;

export type CommandSearchExecResult = Readonly<{
  toolUsed: CommandSearchTool;
  executable: string;
  argv: readonly string[];
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdoutBytesRead: number;
  stdoutChunkCount: number;
  crossChunkRecordSplits: number;
  unterminatedRemainderBytes: number;
  unterminatedFragmentDiscarded: boolean;
  stderr: string;
  normalCompleted: boolean;
  coverage: "complete" | "partial";
  reasons: readonly string[];
  matchedEntries: readonly string[];
  matchedLines: readonly CommandMatchedLineRecord[];
  rgMatches?: readonly RgMatchRecord[];
  queryMatches: 1;
  spawnLedger: readonly CommandSpawnLedgerEntry[];
}>;

export type StreamingProcessResult = Readonly<{
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stderrUtf8: string;
  stdoutBytesRead: number;
  stdoutChunkCount: number;
  stdoutTruncated: boolean;
  timedOut: boolean;
}>;

export function escapeGlobMeta(literal: string): string {
  return String(literal).replace(/([*?[\]{}!\\])/g, "\\$1");
}

/** Pure filesystem PATH lookup with zero child processes (no `which`). */
export function findBinaryOnPathFs(binName: string): string | null {
  const pathEnv = process.env.PATH ?? "";
  for (const dir of pathEnv.split(delimiter)) {
    if (dir.length === 0) continue;
    const candidate = join(dir, binName);
    try {
      const st = statSync(candidate);
      if (st.isFile()) {
        accessSync(candidate, 0o1);
        return candidate;
      }
    } catch {
      // continue searching PATH
    }
  }
  return null;
}

export function runStreamingProcess(input: Readonly<{
  cmd: string;
  args: readonly string[];
  cwd: string;
  timeoutMs?: number;
  maxStdoutBytes?: number;
  onStdoutChunk?: (chunk: Buffer) => void;
}>): Promise<StreamingProcessResult> {
  const {
    cmd,
    args,
    cwd,
    timeoutMs = 60000,
    maxStdoutBytes,
    onStdoutChunk,
  } = input;
  return new Promise((resolvePromise, reject) => {
    const child = spawn(cmd, [...args], { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let stderrUtf8 = "";
    let stdoutBytesRead = 0;
    let stdoutChunkCount = 0;
    let stdoutTruncated = false;
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      if (stdoutTruncated) return;
      stdoutChunkCount += 1;
      const previousBytes = stdoutBytesRead;
      stdoutBytesRead += chunk.length;
      if (maxStdoutBytes !== undefined && stdoutBytesRead > maxStdoutBytes) {
        stdoutTruncated = true;
        const allowedLength = Math.max(0, maxStdoutBytes - previousBytes);
        if (allowedLength > 0 && onStdoutChunk !== undefined) {
          onStdoutChunk(chunk.subarray(0, allowedLength));
        }
        child.kill("SIGTERM");
        return;
      }
      if (onStdoutChunk !== undefined) onStdoutChunk(chunk);
    });

    child.stderr.on("data", (chunk: Buffer) => {
      stderrUtf8 += chunk.toString("utf8");
    });

    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });

    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolvePromise({
        exitCode: code,
        signal,
        stderrUtf8,
        stdoutBytesRead,
        stdoutChunkCount,
        stdoutTruncated,
        timedOut,
      });
    });
  });
}

function normalizeRelPath(scopeRoot: string, rawPath: string): string {
  const resolved = isAbsolute(rawPath) ? rawPath : resolve(scopeRoot, rawPath);
  const rel = relative(scopeRoot, resolved);
  return rel.split(sep).join("/");
}

const sep = "/";

function matchesFileFilter(
  relPath: string,
  fileFilter: CommandSearchFileFilter | null,
): boolean {
  if (fileFilter === null) return true;
  const base = basename(relPath);
  if (fileFilter.exactBasename !== undefined && base !== fileFilter.exactBasename) {
    return false;
  }
  if (fileFilter.suffix !== undefined && !relPath.endsWith(fileFilter.suffix)) {
    return false;
  }
  return true;
}

function hasSubdirsBeyondDepth(scopeRoot: string, maxDepth: number): boolean {
  function walk(directory: string, depth: number): boolean {
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      // An uninspectable subtree cannot be claimed complete.
      return true;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (depth + 1 > maxDepth) return true;
        if (walk(join(directory, entry.name), depth + 1)) return true;
      }
    }
    return false;
  }
  return walk(scopeRoot, 0);
}

export type IncrementalStreamResult = Readonly<{
  matchedEntries: readonly string[];
  matchedLines: readonly CommandMatchedLineRecord[];
  rgMatches?: readonly RgMatchRecord[];
  crossChunkRecordSplits: number;
  unterminatedRemainderBytes: number;
  unterminatedFragmentDiscarded: boolean;
  parseReasons: readonly string[];
  rgMatchRecords: number;
  rgSummaryMatchedLines: number | null;
}>;

/**
 * Creates an incremental stream parser. `pushChunk` consumes only records
 * terminated by their record delimiter (`\n` for rg JSON/grep NUL records,
 * `\0` for rg --files/find -print0). A trailing fragment without the closing
 * delimiter is retained, reported as `unterminatedRemainderBytes`, and never
 * flushed as a fake complete match at stream end.
 */
export function createIncrementalStreamParser(input: Readonly<{
  toolUsed: CommandSearchTool;
  scopeRoot: string;
  physicalFile?: string;
  fileFilter: CommandSearchFileFilter | null;
  losslessRgRecords?: boolean;
}>) {
  const { toolUsed, scopeRoot, fileFilter } = input;
  const filteredMatches: CommandMatchedLineRecord[] = [];
  const rgMatches: RgMatchRecord[] = [];
  const rgJsonDecoder = new TextDecoder("utf-8", { fatal: true });
  const matchedFileSet = new Set<string>();
  let remainder: Buffer = Buffer.alloc(0);
  let crossChunkRecordSplits = 0;
  let rgMatchRecords = 0;
  let rgSummaryMatchedLines: number | null = null;
  const parseReasons = new Set<string>();

  function consumeRgJsonLine(lineBuffer: Buffer): void {
    let event: unknown;
    try {
      event = JSON.parse(input.losslessRgRecords ? rgJsonDecoder.decode(lineBuffer) : lineBuffer.toString("utf8"));
    } catch {
      parseReasons.add("malformed_rg_json_record");
      return;
    }
    if (!isRecord(event) || !isRecord(event.data) || rgSummaryMatchedLines !== null) {
      parseReasons.add("malformed_rg_json_record");
      return;
    }
    if (event.type === "summary") {
      const stats = event.data.stats;
      const matchedLines = isRecord(stats) ? stats.matched_lines : undefined;
      if (typeof matchedLines === "number" && Number.isSafeInteger(matchedLines) && matchedLines >= 0) {
        rgSummaryMatchedLines = matchedLines;
      } else {
        parseReasons.add("malformed_rg_json_record");
      }
      return;
    }
    if (event.type !== "match") {
      if (event.type !== "begin" && event.type !== "end") {
        parseReasons.add("malformed_rg_json_record");
      }
      return;
    }
    rgMatchRecords += 1;
    if (input.losslessRgRecords) {
      const match = readRgMatch(event.data, input.physicalFile);
      if (match === null || fileFilter !== null) {
        parseReasons.add("malformed_rg_json_record");
        return;
      }
      rgMatches.push(match);
    }
    let rawPath = pathOf(event.data, "path.text");
    if (rawPath === null) {
      const encodedPath = pathOf(event.data, "path.bytes");
      if (encodedPath === null) {
        parseReasons.add("malformed_rg_json_record");
        return;
      }
      const decodedPath = decodeUtf8Base64(encodedPath);
      if (decodedPath === null) {
        if (!input.losslessRgRecords) parseReasons.add("unrepresentable_byte_record");
        return;
      }
      rawPath = decodedPath.text;
    }
    if (rawPath === "" || (input.physicalFile !== undefined && rawPath !== input.physicalFile)) {
      parseReasons.add("malformed_rg_json_record");
      return;
    }
    const relPath = normalizeRelPath(scopeRoot, rawPath);
    if (!matchesFileFilter(relPath, fileFilter)) return;
    matchedFileSet.add(relPath);
    const lineNumber = event.data.line_number;
    if (typeof lineNumber !== "number" || !Number.isSafeInteger(lineNumber) || lineNumber < 1) {
      parseReasons.add("malformed_rg_json_record");
      return;
    }
    const rawLineText = pathOf(event.data, "lines.text");
    const encodedLine = pathOf(event.data, "lines.bytes");
    let lineText: string;
    let lineByteLength: number;
    let hasLF: boolean;
    if (rawLineText !== null) {
      hasLF = rawLineText.endsWith("\n");
      lineText = hasLF ? rawLineText.slice(0, -1) : rawLineText;
      lineByteLength = Buffer.byteLength(lineText, "utf8");
    } else if (encodedLine !== null) {
      const decodedLine = decodeUtf8Base64(encodedLine);
      if (decodedLine === null) {
        if (!input.losslessRgRecords) parseReasons.add("unrepresentable_byte_record");
        return;
      }
      hasLF = decodedLine.bytes.length > 0
        && decodedLine.bytes[decodedLine.bytes.length - 1] === 0x0a;
      lineText = hasLF ? decodedLine.text.slice(0, -1) : decodedLine.text;
      lineByteLength = hasLF ? decodedLine.bytes.length - 1 : decodedLine.bytes.length;
    } else {
      parseReasons.add("malformed_rg_json_record");
      return;
    }
    filteredMatches.push({
      relPath,
      lineNumber,
      lineByteLength,
      lineText,
      matchedLineHasTrailingLF: hasLF,
    });
  }

  function consumeGrepNullRecord(recordBuffer: Buffer): void {
    let offset = 0;
    while (offset < recordBuffer.length) {
      const nulIndex = recordBuffer.indexOf(0x00, offset);
      if (nulIndex === -1) break;
      const colonIndex = recordBuffer.indexOf(0x3a, nulIndex + 1);
      if (colonIndex === -1) break;
      const lfIndex = recordBuffer.indexOf(0x0a, colonIndex + 1);
      if (lfIndex === -1) break;
      const rawFilePath = recordBuffer.subarray(offset, nulIndex).toString("utf8");
      const lineNumber = Number.parseInt(recordBuffer.subarray(nulIndex + 1, colonIndex).toString("ascii"), 10);
      const byteLength = lfIndex - (colonIndex + 1);
      const lineSlice = recordBuffer.subarray(colonIndex + 1, lfIndex);
      const lineText = lineSlice.toString("utf8");
      const relPath = normalizeRelPath(scopeRoot, rawFilePath);
      if (matchesFileFilter(relPath, fileFilter)) {
        filteredMatches.push({
          relPath,
          lineNumber,
          lineByteLength: byteLength,
          lineText,
          matchedLineHasTrailingLF: "unobservable_in_grep_stream",
        });
        matchedFileSet.add(relPath);
      }
      offset = lfIndex + 1;
    }
  }

  function pushChunk(chunk: Buffer): void {
    const hadCarryover = remainder.length > 0;
    remainder = hadCarryover ? Buffer.concat([remainder, chunk]) : chunk;
    if (toolUsed === "rg") {
      let start = 0;
      let completedInChunk = 0;
      while (true) {
        const lfIndex = remainder.indexOf(0x0a, start);
        if (lfIndex === -1) break;
        consumeRgJsonLine(remainder.subarray(start, lfIndex));
        completedInChunk += 1;
        start = lfIndex + 1;
      }
      if (hadCarryover && completedInChunk > 0) crossChunkRecordSplits += 1;
      remainder = remainder.subarray(start);
      return;
    }
    if (toolUsed === "grep_bsd" || toolUsed === "grep_gnu") {
      const beforeCount = filteredMatches.length;
      consumeGrepNullRecord(remainder);
      if (hadCarryover && filteredMatches.length > beforeCount) crossChunkRecordSplits += 1;
      // Remainder after the last complete record is retained. Because the
      // grep record parser only consumes null-terminated path + line fields
      // and waits for the terminating LF, the slice inside consumeGrepNullRecord
      // advances; recompute the unused tail by re-parsing offsets.
      remainder = remainderAfterGrepRecords(remainder);
      return;
    }
    if (toolUsed === "rg_files" || toolUsed === "find_P") {
      let start = 0;
      let completedInChunk = 0;
      while (true) {
        const nulIndex = remainder.indexOf(0x00, start);
        if (nulIndex === -1) break;
        if (nulIndex > start) {
          const rawPath = remainder.subarray(start, nulIndex).toString("utf8");
          const relPath = normalizeRelPath(scopeRoot, rawPath);
          if (matchesFileFilter(relPath, fileFilter)) matchedFileSet.add(relPath);
          completedInChunk += 1;
        }
        start = nulIndex + 1;
      }
      if (hadCarryover && completedInChunk > 0) crossChunkRecordSplits += 1;
      remainder = remainder.subarray(start);
    }
  }

  function remainderAfterGrepRecords(buffer: Buffer): Buffer {
    let offset = 0;
    while (offset < buffer.length) {
      const nulIndex = buffer.indexOf(0x00, offset);
      if (nulIndex === -1) break;
      const colonIndex = buffer.indexOf(0x3a, nulIndex + 1);
      if (colonIndex === -1) break;
      const lfIndex = buffer.indexOf(0x0a, colonIndex + 1);
      if (lfIndex === -1) break;
      offset = lfIndex + 1;
    }
    return buffer.subarray(offset);
  }

  function finish(): IncrementalStreamResult {
    return {
      matchedEntries: Array.from(matchedFileSet).sort(),
      matchedLines: Object.freeze([...filteredMatches]),
      ...(input.losslessRgRecords ? { rgMatches: Object.freeze([...rgMatches]) } : {}),
      crossChunkRecordSplits,
      unterminatedRemainderBytes: remainder.length,
      unterminatedFragmentDiscarded: remainder.length > 0,
      parseReasons: [...parseReasons],
      rgMatchRecords,
      rgSummaryMatchedLines,
    };
  }

  return { pushChunk, finish };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function decodeUtf8Base64(value: string): Readonly<{ bytes: Buffer; text: string }> | null {
  try {
    const bytes = Buffer.from(value, "base64");
    if (bytes.length === 0) return null;
    return Object.freeze({
      bytes,
      text: new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    });
  } catch {
    return null;
  }
}

function readRgPayload(value: unknown): { data: RgPayload; buffer: Buffer } | null {
  if (!isRecord(value)) return null;
  if (typeof value.text === "string" && !Object.hasOwn(value, "bytes")) {
    return { data: { text: value.text }, buffer: Buffer.from(value.text) };
  }
  if (typeof value.bytes !== "string" || Object.hasOwn(value, "text")) return null;
  const buffer = Buffer.from(value.bytes, "base64");
  return buffer.toString("base64") === value.bytes ? { data: { bytes: value.bytes }, buffer } : null;
}

function readRgMatch(data: Record<string, unknown>, physicalFile?: string): RgMatchRecord | null {
  const path = readRgPayload(data.path);
  const lines = readRgPayload(data.lines);
  const line = data.line_number;
  const offset = data.absolute_offset;
  if (path === null || path.buffer.length === 0 || path.buffer.includes(0) || lines === null
    || typeof line !== "number" || !Number.isSafeInteger(line) || line < 1
    || typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0
    || !Array.isArray(data.submatches) || data.submatches.length === 0) return null;
  if (physicalFile === undefined
    ? path.buffer[0] === 0x2f || path.buffer.toString("latin1").split("/").includes("..")
    : !path.buffer.equals(Buffer.from(physicalFile))) return null;
  const submatches: RgMatchRecord["submatches"][number][] = [];
  for (const item of data.submatches) {
    if (!isRecord(item)) return null;
    const { start, end } = item;
    const match = readRgPayload(item.match);
    if (match === null || typeof start !== "number" || typeof end !== "number" || !Number.isSafeInteger(start)
      || !Number.isSafeInteger(end) || start < 0 || start >= end || end > lines.buffer.length
      || !lines.buffer.subarray(start, end).equals(match.buffer)) return null;
    submatches.push({ match: match.data, start, end });
  }
  return { path: path.data, lines: lines.data, line_number: line, absolute_offset: offset, submatches };
}

function pathOf(record: Record<string, unknown>, dotted: string): string | null {
  let current: unknown = record;
  for (const part of dotted.split(".")) {
    if (!isRecord(current)) return null;
    if (!Object.hasOwn(current, part)) return null;
    current = current[part];
  }
  return typeof current === "string" ? current : null;
}

export function resolveCommands(input: Readonly<{
  needGrepFlavor: boolean;
  respectVcsIgnore: boolean;
  spawnLedger: CommandSpawnLedgerEntry[];
}>): Promise<Readonly<{
  rg: string | null;
  grep: string | null;
  grepFlavor: "unprobed" | "bsd" | "gnu";
  find: string | null;
}>> {
  return resolveCapabilities(input.needGrepFlavor, input.respectVcsIgnore, input.spawnLedger);
}

export async function resolveCapabilities(
  needGrepFlavor: boolean,
  respectVcsIgnore = false,
  spawnLedger: CommandSpawnLedgerEntry[] = [],
): Promise<Readonly<{
  rg: string | null;
  grep: string | null;
  grepFlavor: "unprobed" | "bsd" | "gnu";
  find: string | null;
}>> {
  const rg = findBinaryOnPathFs("rg");
  const grep = findBinaryOnPathFs("grep");
  const find = findBinaryOnPathFs("find");
  if (respectVcsIgnore && rg === null) {
    throw new TypeError("the requested ignore policy requires ripgrep on PATH");
  }
  let grepFlavor: "unprobed" | "bsd" | "gnu" = "unprobed";
  if (needGrepFlavor && grep !== null) {
    let versionOutput = "";
    const versionResult = await runStreamingProcess({
      cmd: grep,
      args: ["--version"],
      cwd: process.cwd(),
      timeoutMs: 10000,
      onStdoutChunk: (chunk) => {
        versionOutput += chunk.toString("utf8");
      },
    });
    spawnLedger.push({
      purpose: "probe_grep_version",
      cmd: grep,
      args: ["--version"],
      exitCode: versionResult.exitCode,
    });
    const firstLine = `${versionOutput + (versionResult.stderrUtf8 ?? "")}`.trim().split("\n")[0] ?? "";
    if (firstLine.includes("BSD grep")) grepFlavor = "bsd";
    else if (firstLine.includes("GNU grep")) grepFlavor = "gnu";
  }
  return { rg, grep, grepFlavor, find };
}

function buildSearchArgs(input: Readonly<{
  actionKind: "SEARCH_LITERAL" | "SEARCH_TARGET";
  rg: string | null;
  grep: string | null;
  grepFlavor: "unprobed" | "bsd" | "gnu";
  find: string | null;
  queryLiteral: string;
  physicalFile?: string;
  fileFilter: CommandSearchFileFilter | null;
  ignorePolicy: CommandSearchIgnorePolicy;
  explicitLimits: CommandSearchLimits | undefined;
}>): Readonly<{
  cmd: string;
  args: readonly string[];
  toolUsed: CommandSearchTool;
}> {
  const { actionKind, rg, grep, grepFlavor, find, queryLiteral, fileFilter, ignorePolicy, explicitLimits } = input;
  if (input.physicalFile !== undefined && (actionKind !== "SEARCH_LITERAL" || rg === null)) {
    throw Object.assign(new TypeError("Exact file search requires ripgrep"), { code: "RG_REQUIRED" });
  }
  const ignoreArgs = {
    no_ignore: ["--no-ignore", "--hidden"],
    respect_vcs_ignore: ["--no-require-git"],
    ripgrep_default: [],
  }[ignorePolicy];
  const depthArgs = explicitLimits?.maxDepth === undefined
    ? []
    : ["--max-depth", String(explicitLimits.maxDepth + 1)];
  const filterArgs: string[] = [];
  if (fileFilter?.exactBasename !== undefined) {
    filterArgs.push("-g", escapeGlobMeta(fileFilter.exactBasename));
  } else if (fileFilter?.suffix !== undefined) {
    filterArgs.push("-g", `*${escapeGlobMeta(fileFilter.suffix)}`);
  }

  if (actionKind === "SEARCH_LITERAL") {
    if (rg !== null) {
      return {
        cmd: rg,
        args: ["--no-config", "--json", "-n", "-F", "--no-follow", ...ignoreArgs, ...depthArgs, ...filterArgs, "-e", queryLiteral, "--", input.physicalFile ?? "."],
        toolUsed: "rg",
      };
    }
    if (grep !== null && (grepFlavor === "bsd" || grepFlavor === "gnu")) {
      const noFollowRecursiveArgs = grepFlavor === "bsd" ? ["-R", "-p"] : ["-r"];
      const includeArgs: string[] = [];
      if (fileFilter?.exactBasename !== undefined) {
        includeArgs.push(`--include=${escapeGlobMeta(fileFilter.exactBasename)}`);
      } else if (fileFilter?.suffix !== undefined) {
        includeArgs.push(`--include=*${escapeGlobMeta(fileFilter.suffix)}`);
      }
      return {
        cmd: grep,
        args: ["-H", "--null", ...noFollowRecursiveArgs, "-n", "-F", "-I", ...includeArgs, "-e", queryLiteral, "--", "."],
        toolUsed: grepFlavor === "bsd" ? "grep_bsd" : "grep_gnu",
      };
    }
    throw new TypeError("Neither rg nor grep is available for literal search");
  }

  if (rg !== null) {
    return {
      cmd: rg,
      args: ["--files", "--null", "--no-follow", ...ignoreArgs, ...depthArgs, ...filterArgs, "--", "."],
      toolUsed: "rg_files",
    };
  }
  if (find !== null) {
    const findDepthArgs = explicitLimits?.maxDepth === undefined
      ? []
      : ["-maxdepth", String(explicitLimits.maxDepth + 1)];
    const findFilterArgs: string[] = [];
    if (fileFilter?.exactBasename !== undefined) {
      findFilterArgs.push("-name", escapeGlobMeta(fileFilter.exactBasename));
    } else if (fileFilter?.suffix !== undefined) {
      findFilterArgs.push("-name", `*${escapeGlobMeta(fileFilter.suffix)}`);
    }
    return {
      cmd: find,
      args: ["-P", ".", ...findDepthArgs, "-type", "f", ...findFilterArgs, "-print0"],
      toolUsed: "find_P",
    };
  }
  throw new TypeError("Neither rg nor find is available for target search");
}

export async function runDirectorySearchCommand(input: Readonly<{
  actionKind: "SEARCH_LITERAL" | "SEARCH_TARGET";
  physicalDirectory: string;
  physicalFile?: string;
  queryLiteral: string;
  fileFilter: CommandSearchFileFilter | null;
  ignorePolicy: CommandSearchIgnorePolicy;
  explicitLimits: CommandSearchLimits | undefined;
  capabilities: Readonly<{
    rg: string | null;
    grep: string | null;
    grepFlavor: "unprobed" | "bsd" | "gnu";
    find: string | null;
  }>;
  spawnLedger: CommandSpawnLedgerEntry[];
  losslessRgRecords?: boolean;
}>): Promise<CommandSearchExecResult> {
  const { actionKind, physicalDirectory, queryLiteral, fileFilter, ignorePolicy, explicitLimits, capabilities, spawnLedger } = input;
  const built = buildSearchArgs({
    actionKind,
    rg: capabilities.rg,
    grep: capabilities.grep,
    grepFlavor: capabilities.grepFlavor,
    find: capabilities.find,
    queryLiteral,
    ...(input.physicalFile === undefined ? {} : { physicalFile: input.physicalFile }),
    fileFilter,
    ignorePolicy,
    explicitLimits,
  });
  if (
    (built.toolUsed === "grep_bsd" || built.toolUsed === "grep_gnu")
    && explicitLimits?.maxDepth !== undefined
  ) {
    throw Object.assign(
      new TypeError("grep search does not support an explicit maxDepth"),
      { code: "UNSUPPORTED_GREP_MAX_DEPTH" },
    );
  }
  const streamParser = createIncrementalStreamParser({
    toolUsed: built.toolUsed,
    scopeRoot: physicalDirectory,
    ...(input.physicalFile === undefined ? {} : { physicalFile: input.physicalFile }),
    fileFilter,
    losslessRgRecords: input.losslessRgRecords === true && built.toolUsed === "rg",
  });
  const maxStdoutBytes = explicitLimits?.maxStdoutBytes ?? (input.losslessRgRecords ? 32 * 1024 * 1024 : undefined);
  const stream = await runStreamingProcess({
    cmd: built.cmd,
    args: built.args,
    cwd: physicalDirectory,
    timeoutMs: explicitLimits?.timeoutMs ?? 60000,
    ...(maxStdoutBytes === undefined ? {} : { maxStdoutBytes }),
    onStdoutChunk: (chunk) => streamParser.pushChunk(chunk),
  });
  const parsed = streamParser.finish();
  spawnLedger.push({
    purpose: "search_command",
    toolUsed: built.toolUsed,
    cmd: built.cmd,
    args: built.args,
    cwd: physicalDirectory,
    exitCode: stream.exitCode,
    stdoutBytesRead: stream.stdoutBytesRead,
    stdoutChunkCount: stream.stdoutChunkCount,
    crossChunkRecordSplits: parsed.crossChunkRecordSplits,
    unterminatedRemainderBytes: parsed.unterminatedRemainderBytes,
  });
  const reasons: string[] = [];
  let normalCompleted = false;
  let coverage: "complete" | "partial" = "complete";

  if (stream.timedOut) {
    normalCompleted = false;
    coverage = "partial";
    reasons.push("timeout");
  } else if (stream.stdoutTruncated) {
    normalCompleted = false;
    coverage = "partial";
    reasons.push("stdout_max_bytes_exceeded");
  } else if (parsed.unterminatedRemainderBytes > 0) {
    normalCompleted = false;
    coverage = "partial";
    reasons.push("unterminated_stdout_fragment");
  } else {
    const textToolExitOk =
      (stream.exitCode === 0 || stream.exitCode === 1) && stream.stderrUtf8.length === 0;
    const findExitOk = stream.exitCode === 0 && stream.stderrUtf8.length === 0;
    const exitedOk = built.toolUsed === "find_P" ? findExitOk : textToolExitOk;
    if (exitedOk) {
      normalCompleted = true;
      coverage = "complete";
    } else {
      normalCompleted = false;
      coverage = "partial";
      if (
        stream.stderrUtf8.includes("Permission denied") ||
        stream.stderrUtf8.includes("Operation not permitted") ||
        (built.toolUsed === "find_P" && stream.exitCode === 1)
      ) {
        reasons.push("permission_denied");
      } else {
        reasons.push("command_partial_or_error");
      }
    }
  }

  if (parsed.parseReasons.length > 0) {
    normalCompleted = false;
    coverage = "partial";
    reasons.push(...parsed.parseReasons);
  }

  if (normalCompleted && built.toolUsed === "rg") {
    const { rgSummaryMatchedLines, rgMatchRecords } = parsed;
    const streamIssue = rgSummaryMatchedLines === null ? "rg_summary_missing"
      : rgSummaryMatchedLines !== rgMatchRecords ? "rg_match_count_mismatch"
      : (stream.exitCode === 0) !== (rgSummaryMatchedLines > 0) ? "rg_exit_summary_mismatch" : null;
    if (streamIssue !== null) {
      normalCompleted = false;
      coverage = "partial";
      reasons.push(streamIssue);
    }
  }

  if (explicitLimits?.maxDepth !== undefined && hasSubdirsBeyondDepth(physicalDirectory, explicitLimits.maxDepth)) {
    normalCompleted = false;
    coverage = "partial";
    if (!reasons.includes("depth_limit")) reasons.push("depth_limit");
  }

  return {
    toolUsed: built.toolUsed,
    executable: built.cmd,
    argv: Object.freeze([...built.args]),
    exitCode: stream.exitCode,
    signal: stream.signal,
    stdoutBytesRead: stream.stdoutBytesRead,
    stdoutChunkCount: stream.stdoutChunkCount,
    crossChunkRecordSplits: parsed.crossChunkRecordSplits,
    unterminatedRemainderBytes: parsed.unterminatedRemainderBytes,
    unterminatedFragmentDiscarded: parsed.unterminatedFragmentDiscarded,
    stderr: stream.stderrUtf8,
    normalCompleted,
    coverage,
    reasons: Object.freeze(reasons),
    matchedEntries: parsed.matchedEntries,
    matchedLines: parsed.matchedLines,
    ...(parsed.rgMatches === undefined ? {} : { rgMatches: parsed.rgMatches }),
    queryMatches: 1,
    spawnLedger: Object.freeze([...spawnLedger]),
  };
}
