#!/usr/bin/env node
/**
 * Builds, non-ad-hoc signs, verifies, and atomically installs `nn` and `nn-daemon`.
 *
 * Security invariants:
 * - Resolves a valid non-ad-hoc macOS code-signing identity from Keychain
 *   (`Developer ID Application:` > `Apple Development:` > `Mac Developer:` > `Apple Distribution:`).
 * - Fail-closed when no valid certificate exists; NEVER calls `codesign -s -`.
 * - Verifies `codesign --verify --strict` and `codesign -dv --verbose=2` (`Authority=` present,
 *   zero `Signature=adhoc`) BEFORE atomically replacing `~/.nn-node/bin/{nn,nn-daemon}`.
 * - Links `~/.local/bin/{nn,nn-daemon} -> ~/.nn-node/bin/{nn,nn-daemon}` atomically.
 *
 * Usage:
 *   node scripts/install-nn.mjs [--skip-build] [--bins nn,nn-daemon]
 */

import { execFileSync, spawnSync } from "node:child_process";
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

const CERT_PRIORITY = [
  "Developer ID Application:",
  "Apple Development:",
  "Mac Developer:",
  "Apple Distribution:",
];

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..");
const NATIVE_DIR = join(REPO_ROOT, "scripts", "native");
const CARGO_TOML = join(NATIVE_DIR, "Cargo.toml");
const TARGET_DIR = join(NATIVE_DIR, "target");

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
  const allowed = new Set(["nn", "nn-daemon"]);
  for (const b of opts.bins) {
    if (!allowed.has(b)) {
      throw new Error(`Unsupported binary in --bins: ${b}`);
    }
  }
  return opts;
}

function resolveSigningIdentity() {
  const out = execFileSync("security", ["find-identity", "-v", "-p", "codesigning"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  const candidates = [];
  for (const line of out.split(/\r?\n/)) {
    const m = line.match(/^\s*\d+\)\s+([0-9A-Fa-f]{40})\s+"([^"]+)"/);
    if (m) {
      candidates.push({ hash: m[1], name: m[2] });
    }
  }
  for (const prefix of CERT_PRIORITY) {
    const hit = candidates.find((c) => c.name.startsWith(prefix));
    if (hit) {
      if (/adhoc|ad-hoc/i.test(hit.name) || hit.hash === "-") {
        throw new Error(`Refusing ad-hoc identity: ${hit.name}`);
      }
      return hit;
    }
  }
  throw new Error(
    `REFUSED: no valid non-ad-hoc code signing identity found in Keychain (checked ${CERT_PRIORITY.join(", ")}). Never falling back to ad-hoc signing.`,
  );
}

function inspectSignature(binPath) {
  const dv = spawnSync("codesign", ["-dv", "--verbose=2", binPath], {
    encoding: "utf8",
  });
  const text = `${dv.stdout || ""}\n${dv.stderr || ""}`.trim();
  if (/Signature=adhoc/i.test(text) || /flags=.*\badhoc\b/i.test(text)) {
    throw new Error(`REFUSED: ad-hoc signature detected on ${binPath}:\n${text}`);
  }
  const authority = text
    .split(/\r?\n/)
    .find((l) => l.startsWith("Authority="))
    ?.trim();
  if (!authority) {
    throw new Error(`REFUSED: missing Authority= on ${binPath}:\n${text}`);
  }
  const teamIdentifier =
    text
      .split(/\r?\n/)
      .find((l) => l.startsWith("TeamIdentifier="))
      ?.slice("TeamIdentifier=".length)
      .trim() || "not set";
  execFileSync("codesign", ["--verify", "--strict", binPath], { stdio: "pipe" });
  return { authority, teamIdentifier };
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
    const staged = join(installDir, `.tmp-${process.pid}-${binName}`);
    const dest = join(installDir, binName);
    const link = join(localBinDir, binName);
    rmSync(staged, { force: true });
    try {
      copyFileSync(src, staged);
      chmodSync(staged, 0o755);
      execFileSync(
        "codesign",
        ["--force", "--options", "runtime", "--timestamp=none", "--sign", identity.hash, staged],
        { stdio: "inherit" },
      );
      const sig = inspectSignature(staged);
      const digest = sha256File(staged);
      renameSync(staged, dest);
      atomicSymlink(dest, link);
      installed.push({
        name: binName,
        binaryPath: dest,
        symlinkPath: link,
        sha256: digest,
        authority: sig.authority,
        teamIdentifier: sig.teamIdentifier,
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
        signingIdentity: identity.name,
        signingHash: identity.hash,
        installed,
      },
      null,
      2,
    ),
  );
}

main();
