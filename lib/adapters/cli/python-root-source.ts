import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const physicalRootScript = String.raw`
import base64, errno, importlib.machinery, json, os, re, stat, sys

job = json.load(sys.stdin)
class Refusal(Exception):
    pass

def identity(observation):
    return [str(observation.st_dev), str(observation.st_ino)]

def change_identity(observation):
    return [*identity(observation), observation.st_size, observation.st_mtime_ns, observation.st_ctime_ns]

def metadata(folder, module):
    if not module.isidentifier():
        raise Refusal("MODULE_NAME_UNADMITTED")
    suffixes = list(dict.fromkeys(importlib.machinery.EXTENSION_SUFFIXES))
    if not suffixes or len(suffixes) > 16 or any(not re.fullmatch(r"\.[A-Za-z0-9_.-]+", suffix) for suffix in suffixes):
        raise Refusal("EXTENSION_SUFFIXES_UNAVAILABLE")
    observations = []
    for candidate in [module, module + ".pyc", *(module + suffix for suffix in suffixes)]:
        try:
            row = os.stat(candidate, dir_fd=folder, follow_symlinks=False)
            observations.append({"basename": candidate, "status": "exists", "identity": identity(row)})
        except FileNotFoundError:
            observations.append({"basename": candidate, "status": "absent"})
    return observations

def admit_file(folder, name):
    if os.path.basename(name) != name or not name.endswith(".py"):
        raise Refusal("SOURCE_BASENAME_UNADMITTED")
    expected = os.stat(name, dir_fd=folder, follow_symlinks=False)
    if not stat.S_ISREG(expected.st_mode):
        raise Refusal("SOURCE_NOT_REGULAR_PHYSICAL_FILE")
    if expected.st_size > 1024 * 1024:
        raise Refusal("SOURCE_BYTE_LIMIT_EXCEEDED")
    return expected

def read_file(folder, name, admitted=None):
    grant = 1024 * 1024
    expected = admit_file(folder, name)
    if admitted is not None and identity(expected) != admitted:
        raise Refusal("SOURCE_IDENTITY_CHANGED")
    descriptor = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=folder)
    try:
        expected_identity = change_identity(expected)
        before = os.fstat(descriptor)
        if not stat.S_ISREG(before.st_mode) or change_identity(before) != expected_identity:
            raise Refusal("SOURCE_IDENTITY_CHANGED")
        with os.fdopen(descriptor, "rb", closefd=False) as source:
            contents = source.read(grant + 1)
        if len(contents) > grant:
            raise Refusal("SOURCE_BYTE_LIMIT_EXCEEDED")
        if len(contents) != expected.st_size or change_identity(os.fstat(descriptor)) != expected_identity or change_identity(
            os.stat(name, dir_fd=folder, follow_symlinks=False)
        ) != expected_identity:
            raise Refusal("SOURCE_IDENTITY_CHANGED")
        return {"bytes": base64.b64encode(contents).decode("ascii"), "physical": {
            "path": name, "device": str(expected.st_dev), "inode": str(expected.st_ino), "bytes": len(contents),
            "modifiedNs": str(expected.st_mtime_ns), "changedNs": str(expected.st_ctime_ns),
        }}, expected_identity
    finally:
        os.close(descriptor)

def error_code(error):
    return str(error) if isinstance(error, Refusal) else errno.errorcode.get(error.errno, "PHYSICAL_OBSERVATION_FAILED")

def run():
    root = job["root"]
    folder = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        captured = identity(os.fstat(folder))
        if job.get("identity") not in (None, captured):
            raise Refusal("ROOT_IDENTITY_CHANGED")
        if identity(os.lstat(root)) != captured:
            raise Refusal("ROOT_IDENTITY_CHANGED")
        if job["kind"] == "capture":
            value = {"identity": captured}
        elif job["kind"] == "admit":
            value = {"identity": identity(admit_file(folder, job["file"]))}
        elif job["kind"] == "metadata":
            value = {"identity": captured, "observations": metadata(folder, job["module"])}
        elif job["kind"] == "recheck":
            receipts = {}
            identities = {}
            for name in job["files"]:
                try:
                    receipts[name], identities[name] = read_file(folder, name)
                except (Refusal, OSError) as error:
                    receipts[name] = {"reason": error_code(error)}
            if "modules" in job:
                layout = {"layouts": {module: {"identity": captured, "observations": metadata(folder, module)}
                                      for module in job["modules"]}}
            else:
                layout = {"metadata": {"identity": captured, "observations": metadata(folder, job["module"])}}
            # Check both file identities after the last source read and the layout observation.
            for name, observed in identities.items():
                try:
                    if change_identity(os.stat(name, dir_fd=folder, follow_symlinks=False)) != observed:
                        raise Refusal("SOURCE_IDENTITY_CHANGED")
                except (Refusal, OSError) as error:
                    receipts[name] = {"reason": error_code(error)}
            value = {**layout, "files": receipts}
        else:
            value, _ = read_file(folder, job["file"], job.get("admitted"))
        if identity(os.lstat(root)) != captured:
            raise Refusal("ROOT_IDENTITY_CHANGED")
        return value
    finally:
        os.close(folder)

try:
    print(json.dumps({"ok": True, "value": run()}))
except (Refusal, OSError) as error:
    print(json.dumps({"ok": False, "code": error_code(error)}))
`;

type RootKey = readonly [string, string];
type PhysicalFile = {
  path: string;
  device: string;
  inode: string;
  bytes: number;
  modifiedNs: string;
  changedNs: string;
};
type LayoutObservation = {
  identity: RootKey;
  observations: readonly { basename: string; status: "exists" | "absent"; identity?: RootKey }[];
};
type FilePayload = { bytes: string; physical: PhysicalFile };

class PhysicalRootError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

async function runPhysicalRoot<Value>(input: object): Promise<Value> {
  const child = execFileAsync("python3", ["-I", "-B", "-c", physicalRootScript], { maxBuffer: 5 * 1024 * 1024, timeout: 10000 });
  child.child.stdin?.on("error", () => {
    // execFile reports child errors and bounded execution failures.
  });
  child.child.stdin?.end(JSON.stringify(input));
  const { stdout } = await child.catch(error => {
    throw new PhysicalRootError(typeof error?.code === "string" ? error.code : "PHYSICAL_OBSERVER_FAILED");
  });
  const result = JSON.parse(stdout) as { ok: true; value: Value } | { ok: false; code: string };
  if (!result.ok) throw new PhysicalRootError(result.code);
  return result.value;
}

export async function capturePythonPhysicalRoot(root: string) {
  const { identity } = await runPhysicalRoot<{ identity: RootKey }>({ kind: "capture", root });
  return {
    identity,
    metadata(module: string) {
      return runPhysicalRoot<LayoutObservation>({ kind: "metadata", root, identity, module });
    },
    async admit(file: string) {
      const admitted = await runPhysicalRoot<{ identity: RootKey }>({ kind: "admit", root, identity, file });
      return admitted.identity;
    },
    async read(file: string, admitted?: RootKey) {
      const row = await runPhysicalRoot<FilePayload>({ kind: "read", root, identity, file, admitted });
      return { source: Buffer.from(row.bytes, "base64"), physical: row.physical };
    },
    recheck(files: readonly [string, string], module: string) {
      return runPhysicalRoot<{ metadata: LayoutObservation; files: Readonly<Record<string, FilePayload | { reason: string }>> }>(
        { kind: "recheck", root, identity, files, module },
      );
    },
    recheckBatch(files: readonly string[], modules: readonly string[]) {
      return runPhysicalRoot<{ layouts: Readonly<Record<string, LayoutObservation>>;
        files: Readonly<Record<string, FilePayload | { reason: string }>> }>(
        { kind: "recheck", root, identity, files, modules },
      );
    },
  };
}
