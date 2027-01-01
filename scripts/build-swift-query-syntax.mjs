import { execFileSync } from "node:child_process";
import { mkdirSync, renameSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { signMachoBinary } from "./lib/macos-codesign.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const args = process.argv.slice(2);
const prepareCompilerCache = args.includes("--prepare-compiler-cache");
const output = resolve(args.find(arg => arg !== "--prepare-compiler-cache") ?? join(root, "dist/bin"));
const frontend = execFileSync("/usr/bin/xcrun", ["--find", "swift-frontend"], { encoding: "utf8" }).trim();
const host = join(dirname(dirname(frontend)), "lib/swift/host");
const cache = join(output, "../swift-module-cache");
mkdirSync(output, { recursive: true });
mkdirSync(cache, { recursive: true });
const destination = join(output, "nn-code-swift-syntax");
const staging = `${destination}.${process.pid}`;
try {
  execFileSync("/usr/bin/swiftc", [
    "-O", "-I", host, "-L", host, "-module-cache-path", cache, "-Xlinker", "-rpath", "-Xlinker", host,
    join(root, "scripts/native/swift_query_syntax.swift"), "-o", staging,
  ], { stdio: "inherit" });
  signMachoBinary(staging, "org.nnanything.nn-code-swift-syntax");
  renameSync(staging, destination);
} finally {
  rmSync(staging, { force: true });
}

if (prepareCompilerCache) {
  const adapter = pathToFileURL(join(output, "../adapters/cli/swift-query-source.js"));
  const { prepareSwiftQueryCompilerCache } = await import(adapter.href);
  await prepareSwiftQueryCompilerCache();
}
