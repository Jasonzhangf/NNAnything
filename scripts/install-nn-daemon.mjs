#!/usr/bin/env node
/**
 * Installs (or renders) the macOS LaunchAgent plist for `nn-daemon`
 * (`com.nnanything.daemon.plist`).
 *
 * Security invariants:
 * - Verifies a valid NON-ad-hoc macOS code signature (`codesign -dv --verbose=2`)
 *   before installing (FAIL-CLOSED).
 * - NEVER executes `codesign -s -` (ad-hoc signing is strictly forbidden).
 * - Uses fixed paths under `~/.nn-node/` so macOS TCC Accessibility grants persist.
 *
 * Usage:
 *   node scripts/install-nn-daemon.mjs --binary <signed-bin-or-app-exe> [--data-dir ~/.nn-node] [--http 127.0.0.1:17895] [--print-only] [--load]
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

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

function verifyNonAdhocSignature(binaryPath) {
  if (!existsSync(binaryPath)) {
    throw new Error(`Binary not found: ${binaryPath}`);
  }
  let output = "";
  try {
    // codesign -dv writes signature details to stderr.
    execFileSync("codesign", ["-dv", "--verbose=2", binaryPath], {
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
    });
  } catch (err) {
    output = `${err.stdout || ""}\n${err.stderr || ""}`;
    if (!output.includes("Identifier=") && !output.includes("Signature=")) {
      throw new Error(`codesign -dv failed for ${binaryPath}: ${err.message}`);
    }
  }
  if (!output) {
    try {
      output = execFileSync(
        "/bin/sh",
        ["-c", `codesign -dv --verbose=2 "$1" 2>&1`, "_", binaryPath],
        { encoding: "utf8" },
      );
    } catch (err) {
      throw new Error(`codesign inspection failed: ${err.message}`);
    }
  }
  if (/Signature=adhoc/i.test(output) || /flags=.*\badhoc\b/i.test(output)) {
    throw new Error(
      `REFUSED: ${binaryPath} has an ad-hoc signature. Sign with a stable Developer ID / local cert before installing LaunchAgent (never codesign -s -).`,
    );
  }
  const hasAuthority = /^Authority=/m.test(output);
  if (!hasAuthority) {
    throw new Error(
      `REFUSED: ${binaryPath} lacks a stable Authority= signing identity.\n${output.trim()}`,
    );
  }
  execFileSync("codesign", ["--verify", "--strict", binaryPath], {
    stdio: "pipe",
  });
  const authorityLine = output.split(/\r?\n/).find((l) => l.startsWith("Authority=")) || "";
  return authorityLine.trim();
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
  const authority = verifyNonAdhocSignature(opts.binary);
  const plist = buildPlist(opts);

  if (opts.printOnly) {
    console.log(plist);
    console.error(`[install-nn-daemon] Verified signature: ${authority}`);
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
        verifiedSignature: authority,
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
