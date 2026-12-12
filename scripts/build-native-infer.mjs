#!/usr/bin/env node
import { mkdir } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, "..");
const outDir = resolve(rootDir, "dist/bin");
const targets = [
  {
    src: resolve(rootDir, "scripts/native/nn_infer.rs"),
    bin: resolve(outDir, process.platform === "win32" ? "nn-infer.exe" : "nn-infer"),
    label: "Rust native inference binary",
  },
  {
    src: resolve(rootDir, "scripts/native/nn_code.rs"),
    bin: resolve(outDir, process.platform === "win32" ? "nn-code.exe" : "nn-code"),
    label: "Rust nn-code CLI binary",
  },
];

await mkdir(outDir, { recursive: true });
for (const target of targets) {
  execFileSync("rustc", ["--edition", "2021", "-O", target.src, "-o", target.bin], { stdio: "inherit" });
  console.log(`Built ${target.label}:`, target.bin);
}
