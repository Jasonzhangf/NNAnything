#!/usr/bin/env node
// Global canonical installer for nn-browser:
// 1. Installs nn-browser into ~/.nn-node/bin/ and links it from ~/.local/bin/
// 2. Installs thin driver into ~/.nn-node/share/nn-browser/driver.mjs
// 3. Exports approved embedded model into ~/.nn-node/models/nn-browser-policy.nnbin (if absent)
// 4. Stages 2-hour (7200s) single-shot launchd plist (zero in-process polling loop)
// 5. Syncs docs/skills/nn-browser/SKILL.md to ~/.agents/skills/nn-browser/SKILL.md

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { createHash } from "node:crypto";
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  rename,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { assertNonAdhocSigned } from "../../scripts/lib/macos-codesign.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "../..");
const IN_GEMINI_SANDBOX = homedir().includes("/.gemini/");
const DEFAULT_INTERVAL_SEC = 7200;

// Recorded release input, committed with the source revision. Unknown or rebuilt
// binaries require a new reviewed digest; never learn this value from the worktree.
export const DIST_SHA256 = "88dcd125079263d1169f1fff2be7e09a94acc46e941741cfbfd3c3eb244c5002";
// Revision label compiled into the signed binary (build.rs BUILD_GIT_SHA). It is pinned
// here so a binary rebuilt at another revision cannot satisfy this identity. The value is
// the exact source revision recorded in successor-build.json, not the commit that records it.
export const BUILT_REVISION = "e53b86b245f6a53706b54d56ab6d37a810df2fb7";
const SOURCE_INPUTS = [
  "application/browser-runner/driver.mjs",
  "application/browser-runner/search-routes.mjs",
  "application/browser-runner/kinematics.mjs",
  "application/browser-runner/install-global.mjs",
  "scripts/lib/macos-codesign.mjs",
  "docs/skills/nn-browser/SKILL.md",
  ".agents/skills/nn-browser/SKILL.md",
];
export function verifySourceRevision(root, revision = "HEAD") {
  const git = args => execFileSync("git", args, {cwd:root});
  const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
  const sourceRevision = git(["rev-parse", "--verify", `${revision}^{commit}`]).toString().trim();
  if (git(["status", "--porcelain", "--untracked-files=normal"]).length)
    throw new Error("UNSEALED_SOURCE: dirty worktree");
  const inputs = Object.fromEntries(SOURCE_INPUTS.map(path => {
    const expected = sha256(git(["show", `${sourceRevision}:${path}`]));
    if (sha256(readFileSync(join(root, path))) !== expected)
      throw new Error(`UNSEALED_SOURCE: input mismatch: ${path}`);
    return [path, expected];
  }));
  if (inputs["docs/skills/nn-browser/SKILL.md"] !== inputs[".agents/skills/nn-browser/SKILL.md"]) {
    throw new Error("UNSEALED_SOURCE: repo-local .agents/skills/nn-browser/SKILL.md drifted from docs/skills/nn-browser/SKILL.md");
  }
  const recordedInstaller = git(["show", `${sourceRevision}:application/browser-runner/install-global.mjs`]).toString();
  const digest = /export const DIST_SHA256 = "([a-f0-9]{64})";/.exec(recordedInstaller)?.[1];
  const binaryPath = `dist/bin/nn-browser${process.platform === "win32" ? ".exe" : ""}`;
  if (!digest || sha256(readFileSync(join(root, binaryPath))) !== digest)
    throw new Error("UNSEALED_SOURCE: dist binary digest mismatch");
  const revisionLabel = /export const BUILT_REVISION = "([a-f0-9]{7,40})";/.exec(recordedInstaller)?.[1];
  if (!revisionLabel) throw new Error("UNSEALED_SOURCE: missing build revision");
  const {binaryVersion} = JSON.parse(execFileSync(join(root, binaryPath), ["--version"], {encoding:"utf8"}));
  if (binaryVersion?.split("+")[1] !== revisionLabel)
    throw new Error("UNSEALED_SOURCE: dist binary revision mismatch");
  return {sourceRevision, inputs, binaryPath, binarySha256:digest, revisionLabel};
}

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
    nnNodeHome: process.env.NN_NODE_HOME || process.env.NN_BROWSER_HOME || join(USER_HOME, ".nn-node"),
    intervalSec:
      Number(process.env.NN_BROWSER_FLYWHEEL_INTERVAL_SEC || DEFAULT_INTERVAL_SEC) ||
      DEFAULT_INTERVAL_SEC,
    sourceRevision: "HEAD",
    verifySourceOnly: false,
    skipBuild: false,
    installTimer: true,
    installSkill: true,
    foundryDir:
      process.env.NN_BROWSER_FOUNDRY_DIR || "/Volumes/Intel/nn-browser-foundry",
    resetModel: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--from-commit" && argv[i + 1]) opts.sourceRevision = argv[++i];
    else if (arg === "--verify-source-only") opts.verifySourceOnly = true;
    else if (arg === "--skip-build") opts.skipBuild = true;
    else if (arg === "--no-timer" || arg === "--no-schedule") opts.installTimer = false;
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

function renderBrowserFlywheelPlist(nnBrowserBin, nnNodeHome, intervalSec) {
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
    <string>--promote-local</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:${dirname(nnBrowserBin)}</string>
    <key>NN_NODE_HOME</key>
    <string>${nnNodeHome}</string>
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
  const sourceIdentity = verifySourceRevision(REPO_ROOT, opts.sourceRevision);
  if (opts.verifySourceOnly) {
    console.log(JSON.stringify({ok:true, sourceIdentity, copied:false}));
    return;
  }
  const env = {
    ...process.env,
    PATH: `/opt/homebrew/bin:/usr/local/bin:${join(USER_HOME, ".cargo", "bin")}:${process.env.PATH || "/usr/bin:/bin"}`,
    NN_NODE_HOME: opts.nnNodeHome,
    NN_BUILD_GIT_SHA: sourceIdentity.revisionLabel,
  };
  delete env.NN_BROWSER_MODEL_PATH;
  delete env.NN_BROWSER_DB_PATH;
  if (!env.RUSTUP_HOME && existsSync(join(USER_HOME, ".rustup"))) {
    env.RUSTUP_HOME = join(USER_HOME, ".rustup");
  }
  if (!env.CARGO_HOME && existsSync(join(USER_HOME, ".cargo"))) {
    env.CARGO_HOME = join(USER_HOME, ".cargo");
  }

  if (!opts.skipBuild) {
    execFileSync("npm", ["run", "build"], { cwd: REPO_ROOT, stdio: "inherit", env });
  }

  // Re-check after a build and before creating any installation destination.
  verifySourceRevision(REPO_ROOT, opts.sourceRevision);
  // Validate the complete real foundry set into an owned disposable target before
  // replacing any live binary, model, driver, chip or symlink. No bypass route.
  const foundryProbe = await mkdtemp(join(tmpdir(), "nn-browser-install-chips-"));
  try {
    const binary = join(REPO_ROOT, sourceIdentity.binaryPath);
    JSON.parse(execFileSync(binary, ["chips", "sync", "--foundry-dir", opts.foundryDir,
      "--chips-dir", foundryProbe], {encoding:"utf8", env}));
    for (const wire of ["op-slot-bind", "op-trigger-actuate", "op-card-disambig", "op-stack-and-phase"]) {
      if (!existsSync(join(foundryProbe, `${wire}.nnbin`)))
        throw new Error(`INCOMPLETE_BLESSED_SET: ${wire}`);
    }
    execFileSync(binary, ["chips", "permute-check", "--chips-dir", foundryProbe, "--rounds", "25"], {env});
  } finally {
    await rm(foundryProbe, {recursive:true, force:true});
  }
  const canonicalBinDir = join(opts.nnNodeHome, "bin");
  const shareDriverDir = join(opts.nnNodeHome, "share", "nn-browser");
  const modelsDir = join(opts.nnNodeHome, "models");
  await mkdir(canonicalBinDir, { recursive: true });
  await mkdir(shareDriverDir, { recursive: true });
  await mkdir(modelsDir, { recursive: true });
  await mkdir(opts.localBinDir, { recursive: true });

  const ext = process.platform === "win32" ? ".exe" : "";
  const browserName = `nn-browser${ext}`;
  const browserSrc = join(REPO_ROOT, "dist", "bin", browserName);
  assertNonAdhocSigned(browserSrc, env);
  const canonicalNnBrowser = join(canonicalBinDir, browserName);
  const browserLink = join(opts.localBinDir, browserName);
  const staging = `${canonicalNnBrowser}.${process.pid}`;
  try {
    await copyFile(browserSrc, staging);
    await chmod(staging, 0o755);
    await rename(staging, canonicalNnBrowser);
  } finally {
    await rm(staging, { force: true });
  }
  assertNonAdhocSigned(canonicalNnBrowser, env);
  await replaceSymlink(canonicalNnBrowser, browserLink);
  const installedBins = { [browserName]: { canonical: canonicalNnBrowser, link: browserLink } };

  const driverSrc = join(REPO_ROOT, "application", "browser-runner", "driver.mjs");
  const driverDest = join(shareDriverDir, "driver.mjs");
  await copyFile(join(REPO_ROOT,"application","browser-runner","search-routes.mjs"),join(shareDriverDir,"search-routes.mjs"));
  await copyFile(join(REPO_ROOT,"application","browser-runner","kinematics.mjs"),join(shareDriverDir,"kinematics.mjs"));
  await copyFile(driverSrc, driverDest);
  await chmod(driverDest, 0o755);

  const destModelBin = join(modelsDir, "nn-browser-policy.nnbin");
  if (opts.resetModel || !existsSync(destModelBin)) {
    const baseline = execFileSync(canonicalNnBrowser, ["export-baseline"], { env });
    const staged = `${destModelBin}.${process.pid}.tmp`;
    await writeFile(staged, baseline, { flag: "wx", mode: 0o600 });
    await rename(staged, destModelBin);
  }

  // Verify through the same default model selection as the scheduled tick.
  const tickOut = execFileSync(canonicalNnBrowser, ["verify-features"], {
    cwd: REPO_ROOT, encoding: "utf8", env,
  }).trim();

  // Sync 4 blessed NNBIN v2 FiLM cartridges + calibration sidecars from foundry (when present)
  const foundryDir = opts.foundryDir;
  const chipsDestDir = join(opts.nnNodeHome, "chips", "nn-browser");
  let modularChipsSync = null;
  let modularChipsPermute = null;
  if (foundryDir && existsSync(join(foundryDir, "operators"))) {
    await mkdir(chipsDestDir, { recursive: true });
    const syncRaw = execFileSync(
      canonicalNnBrowser,
      ["chips", "sync", "--foundry-dir", foundryDir, "--chips-dir", chipsDestDir],
      { cwd: REPO_ROOT, encoding: "utf8", env },
    ).trim();
    modularChipsSync = JSON.parse(syncRaw);
    const permRaw = execFileSync(
      canonicalNnBrowser,
      ["chips", "permute-check", "--chips-dir", chipsDestDir, "--rounds", "25"],
      { cwd: REPO_ROOT, encoding: "utf8", env },
    ).trim();
    modularChipsPermute = JSON.parse(permRaw);
  }

  const dbPath = join(opts.nnNodeHome, "nn_browser_state.sqlite3");
  let activePlistPath = null;
  if (opts.installTimer) {
    const plistXml = renderBrowserFlywheelPlist(canonicalNnBrowser, opts.nnNodeHome, opts.intervalSec);
    const stagedPlist = join(opts.nnNodeHome, "com.nnanything.nn-browser-flywheel.plist");
    await writeFile(stagedPlist, plistXml, "utf8");

    activePlistPath = stagedPlist;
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

  console.log(
    JSON.stringify(
      {
        ok: true,
        sourceIdentity,
        installedIdentity:Object.fromEntries([canonicalNnBrowser,driverDest,join(shareDriverDir,"search-routes.mjs"),join(shareDriverDir,"kinematics.mjs")].map(path => [path,createHash("sha256").update(readFileSync(path)).digest("hex")])),
        nnNodeHome: opts.nnNodeHome,
        installedBins,
        driverPath: driverDest,
        dbPath,
        modelPath: destModelBin,
        chipsDir: modularChipsSync ? chipsDestDir : null,
        modularChipsSync,
        modularChipsPermute,
        launchAgentPlist: activePlistPath,
        intervalSec: opts.installTimer ? opts.intervalSec : null,
        scheduleMode: opts.installTimer ? "launchd_single_shot_tick" : null,
        skillInstalledPath,
        featureVerification: JSON.parse(tickOut),
      },
      null,
      2,
    ),
  );
}

if (process.argv[1] && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url) await main();
