// Compile ExtractJavaSymbols.java to dist/adapters/cli/java-symbol-jvm using
// a JDK 17+ javac. This build is intentionally free of --add-exports and
// --add-opens because the Java driver only uses the publicly exported
// javax.tools and com.sun.source packages.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveJavac } from "./resolve-javac.mjs";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const SOURCE = path.join(ROOT, "lib", "adapters", "cli", "java-symbol-jvm", "ExtractJavaSymbols.java");
const OUTPUT_DIR = path.join(ROOT, "dist", "adapters", "cli", "java-symbol-jvm");
const REQUIRED_JAVA_MAJOR = 17;

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

const args = process.argv.slice(2);
if (args.some(arg => arg !== "--clean")) {
  fail(`unknown argument: ${args.find(arg => arg !== "--clean")}`);
}
const clean = args.includes("--clean");
let javac;
try {
  javac = resolveJavac(process.env, REQUIRED_JAVA_MAJOR);
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}

mkdirSync(path.join(ROOT, "dist"), { recursive: true });
const staging = clean
  ? mkdtempSync(path.join(ROOT, "dist", ".java-symbol-jvm-build-"))
  : null;
const compileDir = staging ?? OUTPUT_DIR;
mkdirSync(compileDir, { recursive: true });
const compile = spawnSync(javac, ["--release", "17", "-encoding", "UTF-8", "-d", compileDir, SOURCE], {
  cwd: ROOT,
  encoding: "utf8",
  maxBuffer: 16 * 1024 * 1024,
});

if (compile.stdout) process.stdout.write(compile.stdout);
if (compile.stderr) process.stderr.write(compile.stderr);
if (staging !== null && (compile.error !== undefined || compile.status !== 0)) {
  rmSync(staging, { recursive: true, force: true });
}
if (compile.error !== undefined) {
  fail(`failed to start javac: ${compile.error.message}`);
}
if (compile.status !== 0) {
  process.exit(compile.status ?? 1);
}

if (staging !== null) {
  mkdirSync(OUTPUT_DIR, { recursive: true });
  const generated = new Set(readdirSync(staging));
  const names = [...generated].sort((left, right) => {
    if (left === "ExtractJavaSymbols.class") return 1;
    if (right === "ExtractJavaSymbols.class") return -1;
    return left.localeCompare(right);
  });
  for (const name of names) {
    renameSync(path.join(staging, name), path.join(OUTPUT_DIR, name));
  }
  for (const name of readdirSync(OUTPUT_DIR)) {
    if (!generated.has(name)) rmSync(path.join(OUTPUT_DIR, name), { recursive: true, force: true });
  }
  rmSync(staging, { recursive: true, force: true });
}
