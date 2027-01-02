#!/usr/bin/env node
/**
 * Builds, Apple-signs (via scripts/lib/macos-codesign.mjs), verifies, and atomically
 * installs `nn` and `nn-daemon`.
 *
 * Security invariants:
 * - Strictly delegates signing & verification to `scripts/lib/macos-codesign.mjs`.
 * - Fail-closed when no valid Apple certificate exists; ZERO ad-hoc signing.
 * - Verifies `codesign --verify --strict`, `Authority=`, and valid `TeamIdentifier=`
 *   BEFORE atomically replacing `~/.nn-node/bin/{nn,nn-daemon}`.
 * - Links `~/.local/bin/{nn,nn-daemon} -> ~/.nn-node/bin/{nn,nn-daemon}` atomically.
 *
 * Usage:
 *   node scripts/install-nn.mjs [--skip-build] [--bins nn,nn-daemon]
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertNonAdhocSigned,
  resolveSigningIdentity,
  signMachoBinary,
} from "./lib/macos-codesign.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..");
const NATIVE_DIR = join(REPO_ROOT, "scripts", "native");
const CARGO_TOML = join(NATIVE_DIR, "Cargo.toml");
const TARGET_DIR = join(NATIVE_DIR, "target");

const ALLOWED_BINS = new Map([
  ["nn", "com.nnanything.nn"],
  ["nn-daemon", "com.nnanything.daemon"],
]);

function parseArgs(argv) {
  const opts = {
    skipBuild: false,
    bins: ["nn", "nn-daemon"],
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--skip-build") {
      opts.skipBuild = true;
    } else if (a === "--bins" && argv[i + 1]) {
      opts.bins = argv[++i]
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (a === "--help" || a === "-h") {
      console.log("Usage: node scripts/install-nn.mjs [--skip-build] [--bins nn,nn-daemon]");
      process.exit(0);
    } else {
      throw new Error(`Unknown or incomplete option: ${a}`);
    }
  }
  for (const b of opts.bins) {
    if (!ALLOWED_BINS.has(b)) {
      throw new Error(`Unsupported binary in --bins: ${b}`);
    }
  }
  return opts;
}

function sha256File(filePath) {
  const hash = createHash("sha256");
  hash.update(readFileSync(filePath));
  return hash.digest("hex");
}

function atomicSymlink(targetPath, linkPath) {
  const tmpLink = `${linkPath}.tmp-${process.pid}`;
  rmSync(tmpLink, { force: true });
  symlinkSync(targetPath, tmpLink);
  renameSync(tmpLink, linkPath);
}

function buildRelease(bins) {
  const args = ["build", "--release", "--manifest-path", CARGO_TOML];
  for (const b of bins) {
    args.push("--bin", b);
  }
  execFileSync("cargo", args, {
    stdio: "inherit",
    env: { ...process.env, CARGO_TARGET_DIR: TARGET_DIR },
  });
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const identity = resolveSigningIdentity();
  if (!identity && process.platform === "darwin") {
    throw new Error(
      "REFUSED: no valid Apple code signing identity found in Keychain (macos-codesign.mjs). Never falling back to ad-hoc signing.",
    );
  }

  if (!opts.skipBuild) {
    buildRelease(opts.bins);
  }

  const installDir = join(homedir(), ".nn-node", "bin");
  const localBinDir = join(homedir(), ".local", "bin");
  mkdirSync(installDir, { recursive: true });
  mkdirSync(localBinDir, { recursive: true });

  const installed = [];
  for (const binName of opts.bins) {
    const src = join(TARGET_DIR, "release", binName);
    if (!existsSync(src)) {
      throw new Error(`Release binary not found: ${src}`);
    }
    const identifier = ALLOWED_BINS.get(binName);
    const staged = join(installDir, `.tmp-${process.pid}-${binName}`);
    const dest = join(installDir, binName);
    const link = join(localBinDir, binName);
    rmSync(staged, { force: true });
    try {
      copyFileSync(src, staged);
      chmodSync(staged, 0o755);
      signMachoBinary(staged, identifier);
      const sig = assertNonAdhocSigned(staged);
      const digest = sha256File(staged);
      renameSync(staged, dest);
      atomicSymlink(dest, link);
      installed.push({
        name: binName,
        identifier,
        binaryPath: dest,
        symlinkPath: link,
        sha256: digest,
        authorities: sig.authorities || [],
        teamIdentifier: sig.teamIdentifier || null,
      });
    } catch (err) {
      rmSync(staged, { force: true });
      throw err;
    }
  }

  console.log(
    JSON.stringify(
      {
        ok: true,
        signingIdentity: identity ? identity.label : null,
        signingHash: identity ? identity.sha1 : null,
        installed,
      },
      null,
      2,
    ),
  );
}

main();
