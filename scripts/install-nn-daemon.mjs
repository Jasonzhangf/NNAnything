#!/usr/bin/env node
/**
 * Installs (or renders) the macOS LaunchAgent plist for `nn-daemon`
 * (`com.nnanything.daemon.plist`).
 *
 * Security invariants:
 * - Strictly delegates non-ad-hoc signature verification to `scripts/lib/macos-codesign.mjs`
 *   (FAIL-CLOSED on ad-hoc, missing Authority=, or missing TeamIdentifier=).
 * - ZERO ad-hoc signing.
 * - Uses fixed paths under `~/.nn-node/` so macOS TCC Accessibility grants persist.
 *
 * Usage:
 *   node scripts/install-nn-daemon.mjs --binary <signed-bin> [--data-dir ~/.nn-node] [--http 127.0.0.1:17895] [--print-only] [--load]
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { assertNonAdhocSigned } from "./lib/macos-codesign.mjs";

const LABEL = "com.nnanything.daemon";

function parseArgs(argv) {
  const opts = {
    binary: "",
    dataDir: join(homedir(), ".nn-node"),
    http: "",
    model: "",
    printOnly: false,
    load: false,
    plistOut: join(homedir(), "Library", "LaunchAgents", `${LABEL}.plist`),
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--binary" && argv[i + 1]) {
      opts.binary = resolve(argv[++i]);
    } else if (a === "--data-dir" && argv[i + 1]) {
      opts.dataDir = resolve(argv[++i]);
    } else if (a === "--http" && argv[i + 1]) {
      opts.http = argv[++i];
    } else if (a === "--model" && argv[i + 1]) {
      opts.model = resolve(argv[++i]);
    } else if (a === "--plist-out" && argv[i + 1]) {
      opts.plistOut = resolve(argv[++i]);
    } else if (a === "--print-only") {
      opts.printOnly = true;
    } else if (a === "--load") {
      opts.load = true;
    } else if (a === "--help" || a === "-h") {
      console.log(
        "Usage: node scripts/install-nn-daemon.mjs --binary <signed-nn-daemon> [--data-dir <dir>] [--http 127.0.0.1:<port>] [--model <path>] [--plist-out <path>] [--print-only] [--load]",
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown or incomplete option: ${a}`);
    }
  }
  if (!opts.binary) {
    throw new Error("Missing required --binary <path-to-signed-nn-daemon>");
  }
  if (opts.http) {
    const loopback = /^(127\.0\.0\.1|\[::1\]|localhost):\d{1,5}$/;
    if (!loopback.test(opts.http)) {
      throw new Error(`Refusing non-loopback --http address: ${opts.http}`);
    }
  }
  return opts;
}

function xmlEscape(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function buildPlist(opts) {
  const socketPath = join(opts.dataDir, "nn-daemon.sock");
  const logDir = join(opts.dataDir, "logs");
  const programArgs = [
    opts.binary,
    "serve",
    "--socket",
    socketPath,
    "--data-dir",
    opts.dataDir,
  ];
  if (opts.http) {
    programArgs.push("--http", opts.http);
  }
  if (opts.model) {
    programArgs.push("--model", opts.model);
  }
  const argsXml = programArgs.map((a) => `    <string>${xmlEscape(a)}</string>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xmlEscape(LABEL)}</string>
  <key>ProgramArguments</key>
  <array>
${argsXml}
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>WorkingDirectory</key>
  <string>${xmlEscape(opts.dataDir)}</string>
  <key>StandardOutPath</key>
  <string>${xmlEscape(join(logDir, "nn-daemon.out.log"))}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(join(logDir, "nn-daemon.err.log"))}</string>
  <key>ProcessType</key>
  <string>Interactive</string>
</dict>
</plist>
`;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!existsSync(opts.binary)) {
    throw new Error(`Binary not found: ${opts.binary}`);
  }
  const sig = assertNonAdhocSigned(opts.binary);
  const plist = buildPlist(opts);

  if (opts.printOnly) {
    console.log(plist);
    console.error(
      `[install-nn-daemon] Verified signature: team=${sig.teamIdentifier || "n/a"} authority=${(sig.authorities || [])[0] || "n/a"}`,
    );
    return;
  }

  mkdirSync(join(opts.dataDir, "logs"), { recursive: true });
  mkdirSync(join(opts.plistOut, ".."), { recursive: true });
  writeFileSync(opts.plistOut, plist, { encoding: "utf8", mode: 0o644 });
  console.log(
    JSON.stringify(
      {
        ok: true,
        label: LABEL,
        plistPath: opts.plistOut,
        socketPath: join(opts.dataDir, "nn-daemon.sock"),
        teamIdentifier: sig.teamIdentifier || null,
        authorities: sig.authorities || [],
        loaded: false,
      },
      null,
      2,
    ),
  );

  if (opts.load) {
    const uid = process.getuid ? process.getuid() : 0;
    try {
      execFileSync("launchctl", ["bootout", `gui/${uid}/${LABEL}`], { stdio: "ignore" });
    } catch {
      // Not previously loaded.
    }
    execFileSync("launchctl", ["bootstrap", `gui/${uid}`, opts.plistOut], {
      stdio: "inherit",
    });
    console.log(JSON.stringify({ ok: true, loaded: true, label: LABEL }));
  }
}

try {
  main();
} catch (err) {
  console.error(`[install-nn-daemon] ERROR: ${err.message}`);
  process.exit(1);
}
