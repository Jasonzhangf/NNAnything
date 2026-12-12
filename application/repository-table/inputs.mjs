import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const bridge = fileURLToPath(new URL("./table-tool.py", import.meta.url));
const bundled = fileURLToPath(new URL("./extractor.py", import.meta.url));
export const extractor = process.env.NN_CODE_TABLE_EXTRACTOR
  ?? (existsSync(bundled) ? bundled : join(homedir(), ".agents/skills/table-driven-architecture/scripts/table_tool.py"));
export const scriptLanguages = new Map([
  [".ts", "ts"], [".tsx", "ts"], [".mts", "ts"], [".cts", "ts"],
  [".js", "js"], [".jsx", "js"], [".mjs", "js"], [".cjs", "js"],
]);
export const scriptExtensions = [...scriptLanguages.keys()];
export const isConfig = path => /^(?:package|(?:ts|js)config(?:\.[^.]+)*)\.json$/.test(basename(path));

const utf8 = new TextDecoder("utf-8", { fatal: true });
const options = { timeout: 45000, maxBuffer: 128 * 1024 * 1024 };

export function git(repo, args) {
  const env = { ...process.env, GIT_OPTIONAL_LOCKS: "0" };
  for (const key of ["GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_CEILING_DIRECTORIES"]) delete env[key];
  return execFileSync("git", ["-C", repo, ...args], {
    ...options, env, stdio: ["ignore", "pipe", "pipe"],
  });
}

export function worktreeBinding(path) {
  const cwd = realpathSync(path);
  const repo = realpathSync(utf8.decode(git(cwd, ["rev-parse", "--show-toplevel"])).replace(/\r?\n$/, ""));
  const gitDir = realpathSync(utf8.decode(git(repo, ["rev-parse", "--absolute-git-dir"])).replace(/\r?\n$/, ""));
  const root = lstatSync(repo, { bigint: true });
  const gitDirectory = lstatSync(gitDir);
  const identity = JSON.stringify([repo, gitDir, Number(root.dev), Number(root.ino), gitDirectory.dev, gitDirectory.ino]);
  return { repo, identity, rootIdentity: [String(root.dev), String(root.ino)] };
}

export function python(action, repo, input) {
  return JSON.parse(utf8.decode(execFileSync("python3", ["-B", bridge, action, extractor, repo], {
    ...options, input: input === undefined ? undefined : JSON.stringify(input), stdio: ["pipe", "pipe", "pipe"],
  })));
}

function mapFiles(repo) {
  const root = join(repo, ".tables");
  const result = [];
  const directories = [root];
  while (directories.length) {
    const directory = directories.pop();
    if (!lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) continue;
    for (const child of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, child.name);
      if (child.isDirectory()) directories.push(path);
      if (child.isFile() && extname(child.name) === ".md") result.push(relative(repo, path));
    }
  }
  return result;
}

export function inventory(repo, policy) {
  const head = optionalGit(repo, ["symbolic-ref", "--quiet", "HEAD"]);
  const commit = optionalGit(repo, ["rev-parse", "--verify", "--quiet", "HEAD"]);
  const listed = utf8.decode(git(repo, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]));
  const files = Object.create(null);
  const gaps = [];
  const paths = new Set([...listed.split("\0").filter(Boolean), ...mapFiles(repo)]);
  for (const path of [...paths].sort()) {
    const ext = extname(path);
    const overlay = path.startsWith(".tables/") && ext === ".md";
    if (!overlay && path.split(sep).slice(0, -1).some(part => policy.skip.includes(part))) continue;
    if (!overlay && !policy.extensions.includes(ext) && !scriptExtensions.includes(ext) && !isConfig(path)) continue;
    const absolute = join(repo, path);
    let current;
    try {
      current = lstatSync(absolute, { bigint: true, throwIfNoEntry: false });
      if (!current) continue;
      if (!current.isFile() || realpathSync(absolute) !== absolute) {
        gaps.push({ file: path, code: "SOURCE_PATH_NOT_REGULAR_OR_CONFINED" });
        continue;
      }
    } catch (error) {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") continue;
      throw error;
    }
    files[path] = [current.dev, current.ino, current.size, current.mtimeNs, current.ctimeNs].map(String);
  }
  const visited = new Set();
  const excludedConfigs = [];
  for (const path of Object.keys(files).filter(path => scriptExtensions.includes(extname(path)))) {
    for (let dir = dirname(path); !visited.has(dir); dir = dirname(dir)) {
      visited.add(dir);
      for (const name of ["tsconfig.json", "jsconfig.json", "package.json"]) {
        const candidate = join(dir, name);
        if (!Object.hasOwn(files, candidate) && lstatSync(join(repo, candidate), { throwIfNoEntry: false })) {
          excludedConfigs.push(candidate);
        }
      }
    }
  }
  return { head, commit, files, gaps, excludedConfigs: excludedConfigs.sort() };
}

function optionalGit(repo, args) {
  try {
    return utf8.decode(git(repo, args)).trim();
  } catch (error) {
    if (error.status === 1) return null;
    throw error;
  }
}

export const sameRevision = (a, b) => a !== undefined && b !== undefined && a.every((field, index) => field === b[index]);
export const batch = (repo, files, digests) =>
  python("capture", repo, { files, digests, textExtensions: [...scriptExtensions, ".json"] });
