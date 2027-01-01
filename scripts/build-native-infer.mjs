#!/usr/bin/env node
import { copyFileSync, existsSync, renameSync, rmSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { signMachoBinary } from "./lib/macos-codesign.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, "..");
const nativeDir = resolve(rootDir, "scripts/native");
const outDir = resolve(rootDir, "dist/bin");
const modelsOutDir = resolve(rootDir, "dist/models");

function resolveRealHome() {
  const h = homedir();
  const marker = "/.gemini/";
  const idx = h.indexOf(marker);
  if (idx > 0) {
    const cand = h.slice(0, idx);
    if (existsSync(cand)) return cand;
  }
  return h;
}

const realHome = resolveRealHome();
const env = { ...process.env };
if (!env.RUSTUP_HOME && existsSync(join(realHome, ".rustup"))) {
  env.RUSTUP_HOME = join(realHome, ".rustup");
}
if (!env.CARGO_HOME && existsSync(join(realHome, ".cargo"))) {
  env.CARGO_HOME = join(realHome, ".cargo");
}
const exe = name => process.platform === "win32" ? name + ".exe" : name;
const cargo = join(env.CARGO_HOME, "bin", exe("cargo"));
const targetDir = resolve(rootDir, "dist/browser-target");
await mkdir(outDir, { recursive: true });
await mkdir(modelsOutDir, { recursive: true });
execFileSync(existsSync(cargo) ? cargo : "cargo", [
  "build", "--release", "--locked", "--bins",
  "--manifest-path", resolve(nativeDir, "Cargo.toml"), "--target-dir", targetDir,
], { stdio: "inherit", env });

for (const name of ["nn-infer", "nn-code", "nn-browser", "nn-gui"]) {
  // Never overwrite an executable inode that a running session may still map.
  const destination = join(outDir, exe(name));
  const staging = destination + "." + process.pid;
  try {
    copyFileSync(join(targetDir, "release", exe(name)), staging);
    signMachoBinary(staging, `org.nnanything.${name}`, env);
    renameSync(staging, destination);
  } finally {
    rmSync(staging, { force: true });
  }
}

const nnCodeBin = join(outDir, exe("nn-code"));
const defaultPolicyBin = resolve(modelsOutDir, "nn-code-policy.nnbin");
const defaultPolicyPkg = resolve(modelsOutDir, "nn-code-policy.package.json");
if (!existsSync(defaultPolicyBin)) {
  execFileSync(
    nnCodeBin,
    ["flywheel", "bootstrap", "--out", defaultPolicyBin, "--package-out", defaultPolicyPkg],
    { stdio: "inherit", env },
  );
}

const nnBrowserBin = join(outDir, exe("nn-browser"));
const defaultBrowserPolicyBin = resolve(modelsOutDir, "nn-browser-policy.nnbin");
const defaultBrowserPolicyPkg = resolve(modelsOutDir, "nn-browser-policy.package.json");
if (!existsSync(defaultBrowserPolicyBin)) {
  const tmpBootstrapDb = resolve(modelsOutDir, `.bootstrap-browser-${process.pid}.sqlite3`);
  try {
    execFileSync(
      nnBrowserBin,
      [
        "flywheel",
        "bootstrap",
        "--db-path",
        tmpBootstrapDb,
        "--model-path",
        defaultBrowserPolicyBin,
        "--package-json",
        defaultBrowserPolicyPkg,
      ],
      { stdio: "inherit", env },
    );
  } finally {
    for (const suffix of ["", "-wal", "-shm"]) {
      rmSync(tmpBootstrapDb + suffix, { force: true });
    }
  }
}
