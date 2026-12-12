#!/usr/bin/env node
// Global canonical installer for nn-browser:
// 1. Copies canonical binaries into ~/.nn-node/bin/ and symlinks ~/.local/bin/
// 2. Installs thin driver into ~/.nn-node/share/nn-browser/driver.mjs
// 3. Installs bootstrap model into ~/.nn-node/models/nn-browser-policy.nnbin (if absent)
// 4. Stages 2-hour (7200s) single-shot launchd plist (zero in-process polling loop)
// 5. Syncs docs/skills/nn-browser/SKILL.md to ~/.agents/skills/nn-browser/SKILL.md

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "../..");
const IN_GEMINI_SANDBOX = homedir().includes("/.gemini/");
const DEFAULT_INTERVAL_SEC = 7200;

function resolveRealUserHome() {
  if (process.env.NN_BROWSER_USER_HOME && existsSync(process.env.NN_BROWSER_USER_HOME)) {
    return resolve(process.env.NN_BROWSER_USER_HOME);
  }
  const h = homedir();
  const marker = "/.gemini/";
  const idx = h.indexOf(marker);
  if (idx > 0) {
    const cand = h.slice(0, idx);
    if (existsSync(cand)) return cand;
  }
  return h;
}

const USER_HOME = resolveRealUserHome();

function parseArgs(argv) {
  const opts = {
    localBinDir: process.env.NN_BROWSER_INSTALL_DIR || join(USER_HOME, ".local", "bin"),
    nnNodeHome: process.env.NN_BROWSER_HOME || join(USER_HOME, ".nn-node"),
    intervalSec:
      Number(process.env.NN_BROWSER_FLYWHEEL_INTERVAL_SEC || DEFAULT_INTERVAL_SEC) ||
      DEFAULT_INTERVAL_SEC,
    skipBuild: false,
    installSkill: true,
    resetModel: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--skip-build") opts.skipBuild = true;
    else if (arg === "--no-skill") opts.installSkill = false;
    else if (arg === "--reset-model") opts.resetModel = true;
    else if (arg === "--interval-sec" && argv[i + 1]) {
      opts.intervalSec = Math.max(60, Number(argv[i + 1]) || DEFAULT_INTERVAL_SEC);
      i += 1;
    } else if (arg === "--bin-dir" && argv[i + 1]) {
      opts.localBinDir = resolve(argv[i + 1]);
      i += 1;
    } else if (arg === "--nn-node-home" && argv[i + 1]) {
      opts.nnNodeHome = resolve(argv[i + 1]);
      i += 1;
    }
  }
  return opts;
}

async function replaceSymlink(target, linkPath) {
  try {
    await lstat(linkPath);
    await unlink(linkPath);
  } catch {
    // link does not exist yet
  }
  await symlink(target, linkPath);
}

function renderBrowserFlywheelPlist(nnBrowserBin, dbPath, modelPath, driverPath, intervalSec) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.nnanything.nn-browser-flywheel</string>
  <key>ProgramArguments</key>
  <array>
    <string>${nnBrowserBin}</string>
    <string>flywheel</string>
    <string>tick</string>
    <string>--db-path</string>
    <string>${dbPath}</string>
    <string>--model-path</string>
    <string>${modelPath}</string>
    <string>--promote-local</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:${dirname(nnBrowserBin)}</string>
    <key>NN_BROWSER_HOME</key>
    <string>${dirname(dbPath)}</string>
    <key>NN_BROWSER_DRIVER_PATH</key>
    <string>${driverPath}</string>
  </dict>
  <key>StartInterval</key>
  <integer>${intervalSec}</integer>
  <key>RunAtLoad</key>
  <true/>
</dict>
</plist>
`;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const env = {
    ...process.env,
    PATH: `/opt/homebrew/bin:/usr/local/bin:${join(USER_HOME, ".cargo", "bin")}:${process.env.PATH || "/usr/bin:/bin"}`,
    NN_BROWSER_HOME: opts.nnNodeHome,
  };
  if (!env.RUSTUP_HOME && existsSync(join(USER_HOME, ".rustup"))) {
    env.RUSTUP_HOME = join(USER_HOME, ".rustup");
  }
  if (!env.CARGO_HOME && existsSync(join(USER_HOME, ".cargo"))) {
    env.CARGO_HOME = join(USER_HOME, ".cargo");
  }

  if (!opts.skipBuild) {
    execFileSync("npm", ["run", "build"], { cwd: REPO_ROOT, stdio: "inherit", env });
  }

  const canonicalBinDir = join(opts.nnNodeHome, "bin");
  const shareDriverDir = join(opts.nnNodeHome, "share", "nn-browser");
  const modelsDir = join(opts.nnNodeHome, "models");
  await mkdir(canonicalBinDir, { recursive: true });
  await mkdir(shareDriverDir, { recursive: true });
  await mkdir(modelsDir, { recursive: true });
  await mkdir(opts.localBinDir, { recursive: true });

  const ext = process.platform === "win32" ? ".exe" : "";
  const binNames = [`nn-browser${ext}`, `nn-code${ext}`, `nn-infer${ext}`];
  const installedBins = {};

  for (const name of binNames) {
    const distSrc = join(REPO_ROOT, "dist", "bin", name);
    if (!existsSync(distSrc)) continue;
    const canonicalDest = join(canonicalBinDir, name);
    const symlinkDest = join(opts.localBinDir, name);
    await copyFile(distSrc, canonicalDest);
    await chmod(canonicalDest, 0o755);
    await replaceSymlink(canonicalDest, symlinkDest);
    installedBins[name] = { canonical: canonicalDest, link: symlinkDest };
  }

  const driverSrc = join(REPO_ROOT, "application", "browser-runner", "driver.mjs");
  const driverDest = join(shareDriverDir, "driver.mjs");
  await copyFile(driverSrc, driverDest);
  await chmod(driverDest, 0o755);

  const srcModelBin = join(REPO_ROOT, "dist", "models", "nn-browser-policy.nnbin");
  const srcModelPkg = join(REPO_ROOT, "dist", "models", "nn-browser-policy.package.json");
  const destModelBin = join(modelsDir, "nn-browser-policy.nnbin");
  const destModelPkg = join(modelsDir, "nn-browser-policy.package.json");
  const canonicalNnBrowser = join(canonicalBinDir, `nn-browser${ext}`);

  if (!existsSync(srcModelBin)) {
    const tmpDb = join(modelsDir, `.bootstrap-${process.pid}.sqlite3`);
    execFileSync(
      canonicalNnBrowser,
      [
        "flywheel",
        "bootstrap",
        "--db-path",
        tmpDb,
        "--model-path",
        srcModelBin,
        "--package-json",
        srcModelPkg,
      ],
      { cwd: REPO_ROOT, stdio: "inherit", env },
    );
  }
  if (opts.resetModel || !existsSync(destModelBin)) {
    await copyFile(srcModelBin, destModelBin);
    if (existsSync(srcModelPkg)) {
      await copyFile(srcModelPkg, destModelPkg);
    }
  }

  const dbPath = join(opts.nnNodeHome, "nn_browser_state.sqlite3");
  const plistXml = renderBrowserFlywheelPlist(
    canonicalNnBrowser,
    dbPath,
    destModelBin,
    driverDest,
    opts.intervalSec,
  );
  const stagedPlist = join(opts.nnNodeHome, "com.nnanything.nn-browser-flywheel.plist");
  await writeFile(stagedPlist, plistXml, "utf8");

  let activePlistPath = stagedPlist;
  if (!IN_GEMINI_SANDBOX && process.platform === "darwin") {
    try {
      const laDir = join(USER_HOME, "Library", "LaunchAgents");
      await mkdir(laDir, { recursive: true });
      const laDest = join(laDir, "com.nnanything.nn-browser-flywheel.plist");
      await writeFile(laDest, plistXml, "utf8");
      activePlistPath = laDest;
    } catch {
      // keep staged plist in ~/.nn-node when LaunchAgents write is sandboxed
    }
  }

  let skillInstalledPath = null;
  if (opts.installSkill) {
    const skillSrc = join(REPO_ROOT, "docs", "skills", "nn-browser", "SKILL.md");
    if (existsSync(skillSrc)) {
      const globalSkillDir = join(USER_HOME, ".agents", "skills", "nn-browser");
      await mkdir(globalSkillDir, { recursive: true });
      const destSkill = join(globalSkillDir, "SKILL.md");
      await copyFile(skillSrc, destSkill);
      skillInstalledPath = destSkill;
    }
  }

  // Run one initial non-polling verification tick so DB schema & curriculum anchors are ready
  const tickOut = execFileSync(
    canonicalNnBrowser,
    ["verify-features", "--db-path", dbPath, "--model-path", destModelBin],
    { cwd: REPO_ROOT, encoding: "utf8", env },
  ).trim();

  console.log(
    JSON.stringify(
      {
        ok: true,
        nnNodeHome: opts.nnNodeHome,
        installedBins,
        driverPath: driverDest,
        dbPath,
        modelPath: destModelBin,
        launchAgentPlist: activePlistPath,
        intervalSec: opts.intervalSec,
        scheduleMode: "launchd_single_shot_tick",
        skillInstalledPath,
        featureVerification: JSON.parse(tickOut),
      },
      null,
      2,
    ),
  );
}

await main();
