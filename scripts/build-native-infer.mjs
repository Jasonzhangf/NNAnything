#!/usr/bin/env node
import { mkdir } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, "..");
const srcPath = resolve(rootDir, "scripts/native/nn_infer.rs");
const outDir = resolve(rootDir, "dist/bin");
const outBin = resolve(outDir, process.platform === "win32" ? "nn-infer.exe" : "nn-infer");

await mkdir(outDir, { recursive: true });
execFileSync("rustc", ["--edition", "2021", "-O", srcPath, "-o", outBin], { stdio: "inherit" });
console.log("Built Rust native inference binary:", outBin);
