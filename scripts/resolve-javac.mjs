import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";

function probeJavac(candidate, requiredMajor) {
  if (!existsSync(candidate)) return null;
  const run = spawnSync(candidate, ["--version"], { encoding: "utf8", timeout: 5000 });
  if (run.error !== undefined || run.status !== 0) return null;
  const output = `${run.stdout ?? ""}\n${run.stderr ?? ""}`;
  const match = /javac\s+(\d+)/i.exec(output) ?? /version\s+"?(\d+)/i.exec(output);
  if (match === null) return null;
  const major = Number.parseInt(match[1] ?? "0", 10);
  if (!Number.isSafeInteger(major) || major < requiredMajor) return null;
  return candidate;
}

export function resolveJavac(env, requiredMajor) {
  const candidates = [];
  const explicit = env.NN_CODE_JAVAC_BIN;
  if (explicit !== undefined && explicit.trim().length > 0) {
    candidates.push({ path: explicit.trim(), explicit: true });
  }
  const javaBin = env.NN_CODE_JAVA_BIN ?? env.NN_CODE_KOTLIN_JAVA_BIN;
  if (javaBin !== undefined && javaBin.length > 0) {
    candidates.push({ path: path.join(path.dirname(javaBin), "javac"), explicit: false });
  }
  const javaHome = env.JAVA_HOME;
  if (javaHome !== undefined && javaHome.trim().length > 0) {
    candidates.push({ path: path.join(javaHome.trim(), "bin", "javac"), explicit: false });
  }
  candidates.push({ path: "/opt/homebrew/opt/openjdk@17/bin/javac", explicit: false });
  candidates.push({ path: "/opt/homebrew/opt/openjdk/bin/javac", explicit: false });
  for (const dir of (env.PATH ?? "").split(path.delimiter)) {
    if (dir.length === 0) continue;
    candidates.push({ path: path.join(dir, "javac"), explicit: false });
  }

  for (const candidate of candidates) {
    const found = probeJavac(candidate.path, requiredMajor);
    if (found !== null) return found;
    if (candidate.explicit) {
      throw new Error(`invalid NN_CODE_JAVAC_BIN (${candidate.path}): expected JDK ${requiredMajor}+ javac`);
    }
  }
  throw new Error(`missing required JDK ${requiredMajor}+ compiler (javac): checked NN_CODE_JAVAC_BIN, JAVA_HOME, /opt/homebrew/opt/openjdk@17/bin/javac, and PATH`);
}
