#!/usr/bin/env node
// Single canonical macOS code signing and non-ad-hoc verification module for NNAnything.
// Fails closed on any ad-hoc identity, missing Apple certificate, or invalid signature.

import { execFileSync, spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const SIGNING_IDENTITY_PREFIX_PRIORITY = [
  "Developer ID Application:",
  "Apple Development:",
  "Mac Developer:",
  "Apple Distribution:",
];

export const FORBIDDEN_IDENTITY_TOKENS = new Set(["-", "adhoc", "ad-hoc"]);

const SECURITY_BIN = "/usr/bin/security";
const CODESIGN_BIN = "/usr/bin/codesign";

export function validateExplicitIdentity(raw) {
  if (raw === undefined || raw === null) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;
  if (FORBIDDEN_IDENTITY_TOKENS.has(trimmed.toLowerCase())) {
    throw new Error(
      `FORBIDDEN_ADHOC_SIGNING_IDENTITY: explicit identity "${trimmed}" is prohibited; ad-hoc signing is banned in NNAnything.`,
    );
  }
  return trimmed;
}

export function selectAppleSigningIdentity(securityOutput) {
  if (typeof securityOutput !== "string" || !securityOutput.trim()) {
    return null;
  }
  let best = null;
  for (const rawLine of securityOutput.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.includes("CSSMERR_") || line.includes("REVOKED")) {
      continue;
    }
    const match = /^\d+\)\s+([0-9A-Fa-f]{40})\s+"([^"]+)"/.exec(line);
    if (!match) continue;
    const sha1 = match[1].toUpperCase();
    const label = match[2].trim();
    const priorityIdx = SIGNING_IDENTITY_PREFIX_PRIORITY.findIndex(prefix =>
      label.startsWith(prefix),
    );
    if (priorityIdx === -1) {
      // Skip non-Apple self-signed identities (e.g. local custom certs without TeamIdentifier).
      continue;
    }
    const priority = priorityIdx + 1;
    if (best === null || priority < best.priority) {
      best = { sha1, label, priority };
    }
  }
  return best;
}

function queryKeychainIdentities() {
  const res = spawnSync(SECURITY_BIN, ["find-identity", "-v", "-p", "codesigning"], {
    encoding: "utf8",
  });
  if (res.error) {
    return "";
  }
  return `${res.stdout || ""}\n${res.stderr || ""}`;
}

export function resolveSigningIdentity(env = process.env) {
  const explicit = validateExplicitIdentity(env.NN_MAC_SIGN_IDENTITY);
  if (explicit) {
    return { sha1: explicit, label: explicit, priority: 0 };
  }
  return selectAppleSigningIdentity(queryKeychainIdentities());
}

export function isUnsignedCiAllowed(env = process.env) {
  if (process.platform !== "darwin") return false;
  if (env.GITHUB_ACTIONS !== "true" || env.CI !== "true") return false;
  if (validateExplicitIdentity(env.NN_MAC_SIGN_IDENTITY)) return false;
  return resolveSigningIdentity(env) === null;
}

export function parseCodesignDetails(output) {
  const text = String(output || "");
  const isAdhoc = /Signature=adhoc/i.test(text);
  const authorities = [];
  let teamIdentifier = null;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith("Authority=")) {
      const value = line.slice("Authority=".length).trim();
      if (value) authorities.push(value);
    } else if (line.startsWith("TeamIdentifier=")) {
      const value = line.slice("TeamIdentifier=".length).trim();
      if (value && value.toLowerCase() !== "not set") {
        teamIdentifier = value;
      } else {
        teamIdentifier = null;
      }
    }
  }
  return { isAdhoc, authorities, teamIdentifier };
}

export function assertNonAdhocSigned(binPath, env = process.env) {
  validateExplicitIdentity(env.NN_MAC_SIGN_IDENTITY);
  if (process.platform !== "darwin") {
    return { ok: true, skipped: true, reason: "non_darwin" };
  }
  if (isUnsignedCiAllowed(env)) {
    return { ok: true, skipped: true, reason: "github_actions_ci_no_cert" };
  }
  const verify = spawnSync(CODESIGN_BIN, ["--verify", "--strict", binPath], {
    encoding: "utf8",
  });
  if (verify.status !== 0) {
    const detail = `${verify.stdout || ""}${verify.stderr || ""}`.trim();
    throw new Error(`CODESIGN_VERIFY_FAILED (${binPath}): ${detail || `exit ${verify.status}`}`);
  }
  const inspect = spawnSync(CODESIGN_BIN, ["-dv", "--verbose=2", binPath], {
    encoding: "utf8",
  });
  const combined = `${inspect.stdout || ""}\n${inspect.stderr || ""}`.trim();
  if (inspect.status !== 0) {
    throw new Error(`CODESIGN_INSPECT_FAILED (${binPath}): ${combined || `exit ${inspect.status}`}`);
  }
  const details = parseCodesignDetails(combined);
  if (details.isAdhoc) {
    throw new Error(
      `FORBIDDEN_ADHOC_SIGNATURE (${binPath}): binary has Signature=adhoc; ad-hoc artifacts are banned.`,
    );
  }
  if (details.authorities.length === 0) {
    throw new Error(
      `MISSING_CODESIGN_AUTHORITY (${binPath}): binary lacks an Authority= certificate chain.`,
    );
  }
  if (!details.teamIdentifier) {
    throw new Error(
      `MISSING_TEAM_IDENTIFIER (${binPath}): binary lacks a valid TeamIdentifier=.`,
    );
  }
  return {
    ok: true,
    skipped: false,
    teamIdentifier: details.teamIdentifier,
    authorities: details.authorities,
  };
}

export function signMachoBinary(binPath, identifier, env = process.env) {
  if (process.platform !== "darwin") {
    return { ok: true, skipped: true, reason: "non_darwin" };
  }
  const identity = resolveSigningIdentity(env);
  if (!identity) {
    if (isUnsignedCiAllowed(env)) {
      process.stderr.write(
        `[macos-codesign] skipping signing for ${binPath}: github_actions_ci_no_cert (do not distribute or install locally)\n`,
      );
      return { ok: true, skipped: true, reason: "github_actions_ci_no_cert" };
    }
    throw new Error(
      `NO_VALID_APPLE_SIGNING_IDENTITY: cannot sign ${binPath}. Ad-hoc fallback is banned in NNAnything; install a valid Apple Development or Developer ID Application certificate.`,
    );
  }
  execFileSync(
    CODESIGN_BIN,
    [
      "--force",
      "--sign",
      identity.sha1,
      "--options",
      "runtime",
      "--timestamp=none",
      "--identifier",
      identifier,
      binPath,
    ],
    { stdio: "inherit", env },
  );
  return assertNonAdhocSigned(binPath, env);
}

function runCli(argv) {
  const [cmd, binPath, identifier] = argv;
  if (cmd === "sign") {
    if (!binPath || !identifier) {
      throw new Error("Usage: node scripts/lib/macos-codesign.mjs sign <binPath> <identifier>");
    }
    const result = signMachoBinary(resolve(binPath), identifier);
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return;
  }
  if (cmd === "verify") {
    if (!binPath) {
      throw new Error("Usage: node scripts/lib/macos-codesign.mjs verify <binPath>");
    }
    const result = assertNonAdhocSigned(resolve(binPath));
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return;
  }
  throw new Error(
    "Usage: node scripts/lib/macos-codesign.mjs <sign <binPath> <identifier> | verify <binPath>>",
  );
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    runCli(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  }
}
