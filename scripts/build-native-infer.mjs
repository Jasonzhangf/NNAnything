#!/usr/bin/env node
import { copyFileSync, existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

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
const cargoRustc = join(realHome, ".cargo", "bin", process.platform === "win32" ? "rustc.exe" : "rustc");
const rustcBin = existsSync(cargoRustc) ? cargoRustc : "rustc";

const latestSrcMtime = Math.max(
  statSync(fileURLToPath(import.meta.url)).mtimeMs,
  ...readdirSync(nativeDir)
    .filter((f) => f.endsWith(".rs"))
    .map((f) => statSync(join(nativeDir, f)).mtimeMs),
);

const targets = [
  {
    src: resolve(rootDir, "scripts/native/nn_infer.rs"),
    bin: resolve(outDir, process.platform === "win32" ? "nn-infer.exe" : "nn-infer"),
    label: "Rust native inference binary",
  },
  {
    src: resolve(rootDir, "scripts/native/nn_code.rs"),
    bin: resolve(outDir, process.platform === "win32" ? "nn-code.exe" : "nn-code"),
    label: "Rust single-table nn-code CLI binary",
  },
  {
    manifest: resolve(nativeDir, "Cargo.toml"),
    bin: resolve(outDir, process.platform === "win32" ? "nn-browser.exe" : "nn-browser"),
    label: "Rust single-table nn-browser CLI binary",
  },
];

await mkdir(outDir, { recursive: true });
await mkdir(modelsOutDir, { recursive: true });

const forceRebuild = env.NN_FORCE_NATIVE_BUILD === "1";

for (const target of targets) {
  if (target.manifest) {
    const dir = resolve(rootDir, "dist/browser-target");
    execFileSync(join(dirname(rustcBin), process.platform === "win32" ? "cargo.exe" : "cargo"),
      ["build", "--release", "--locked", "--manifest-path", target.manifest, "--target-dir", dir],
      {stdio:"inherit", env});
    copyFileSync(join(dir,"release",process.platform === "win32" ? "nn-browser.exe" : "nn-browser"), target.bin);
    continue;
  }
  if (!forceRebuild && existsSync(target.bin) && statSync(target.bin).mtimeMs >= latestSrcMtime) {
    continue;
  }
  execFileSync(rustcBin, ["--edition", "2021", "-O", target.src, "-o", target.bin], {
    stdio: "inherit",
    env,
  });
  console.log("Built " + target.label + ":", target.bin);
}

const nnCodeBin = targets[1].bin;
const defaultPolicyBin = resolve(modelsOutDir, "nn-code-policy.nnbin");
const defaultPolicyPkg = resolve(modelsOutDir, "nn-code-policy.package.json");
if (!existsSync(defaultPolicyBin)) {
  execFileSync(
    nnCodeBin,
    ["flywheel", "bootstrap", "--out", defaultPolicyBin, "--package-out", defaultPolicyPkg],
    { stdio: "inherit", env },
  );
}

const nnBrowserBin = targets[2].bin;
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
