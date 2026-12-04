import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { promisify } from "node:util";

const maximumBlobBytes = 256 * 1024;
const run = promisify(execFile);
const git = "/usr/bin/git";
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

type GitRead = { argv: string[]; exit: number | null; error: string | null; output: string | null; outputBytes: number };
type BlobState = "missing" | "ancestor_kind" | "wrong_kind" | "io_failed" | "read_limited";
export type RustModuleBlob =
  | { state: "blob_observed"; blob: string; size: number; bytes: Buffer }
  | { state: BlobState; blob?: string; size?: number };

function gitEnvironment() {
  const env = { ...process.env, GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1", GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" };
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_INDEX_FILE", "GIT_NAMESPACE", "GIT_CONFIG_COUNT", "GIT_CONFIG_PARAMETERS"]) {
    delete (env as NodeJS.ProcessEnv)[key];
  }
  return env;
}

export async function bindRustModuleGitTree(repo: string, revision: string, operations: GitRead[]) {
  const root = await realpath(repo).catch(() => null);
  if (root === null) return { reason: "RUST_MODULE_REPOSITORY_UNAVAILABLE" } as const;
  const env = gitEnvironment();
  async function command(args: string[], binary = false) {
    const argv = [git, "-C", root!, "--literal-pathspecs", "-c", "protocol.allow=never", ...args];
    try {
      const { stdout } = await run(git, argv.slice(1), { env, timeout: 5000,
        maxBuffer: binary ? maximumBlobBytes : 8192, encoding: "buffer" });
      const output = binary ? null : utf8.decode(stdout);
      operations.push({ argv, exit: 0, error: null, output, outputBytes: stdout.length });
      return stdout;
    } catch (error) {
      const { code, stdout } = error as { code?: number | string; stdout?: Buffer };
      operations.push({ argv, exit: typeof code === "number" ? code : null,
        error: typeof code === "string" ? code : "GIT_OBSERVATION_FAILED", output: null, outputBytes: stdout?.length ?? 0 });
      return null;
    }
  }
  const top = await command(["rev-parse", "--show-toplevel"]);
  if (top === null || top.toString("utf8").replace(/\n$/u, "") !== root) {
    return { reason: "RUST_MODULE_REPOSITORY_UNAVAILABLE" } as const;
  }
  const format = (await command(["rev-parse", "--show-object-format"]))?.toString("ascii").trim();
  const idPattern = format === "sha1" ? /^[0-9a-f]{40}$/u : format === "sha256" ? /^[0-9a-f]{64}$/u : null;
  if (!idPattern) return { reason: "RUST_MODULE_OBJECT_FORMAT_UNAVAILABLE" } as const;
  if (/^[0-9a-f]+$/u.test(revision) && !idPattern.test(revision)) {
    return { reason: "RUST_MODULE_OBJECT_FORMAT_MISMATCH" } as const;
  }
  const resolved = (await command(["rev-parse", "--verify", "--end-of-options", revision + "^{tree}"]))?.toString("ascii").trim();
  if (!resolved || !idPattern.test(resolved)) return { reason: "RUST_MODULE_TREE_UNAVAILABLE" } as const;

  async function inspect(file: string): Promise<RustModuleBlob> {
    let tree = resolved!;
    let blob = "";
    const segments = file.split("/");
    for (const [index, component] of segments.entries()) {
      const raw = await command(["ls-tree", "-z", "--full-tree", tree, "--", component]);
      if (raw === null) return { state: "io_failed" };
      if (raw.length === 0) return { state: "missing" };
      const record = /^([0-7]{6}) (blob|tree|commit) ([0-9a-f]+)\t([^\0]+)\0$/u.exec(utf8.decode(raw));
      if (!record || record[4] !== component || !idPattern!.test(record[3]!)) return { state: "io_failed" };
      const [, mode, kind, object] = record;
      if (index < segments.length - 1) {
        if (mode !== "040000" || kind !== "tree") return { state: "ancestor_kind" };
        tree = object!;
      } else {
        if ((mode !== "100644" && mode !== "100755") || kind !== "blob") return { state: "wrong_kind" };
        blob = object!;
      }
    }
    const reported = (await command(["cat-file", "-s", blob]))?.toString("ascii").trim() ?? "";
    const size = Number(reported);
    if (!/^\d+$/u.test(reported) || !Number.isSafeInteger(size)) return { state: "io_failed", blob };
    if (size > maximumBlobBytes) return { state: "read_limited", blob, size };
    const bytes = await command(["cat-file", "blob", blob], true);
    if (bytes === null || bytes.length !== size) return { state: "io_failed", blob, size };
    return { state: "blob_observed", blob, size, bytes };
  }
  return { tree: resolved, objectFormat: format, inspect } as const;
}
