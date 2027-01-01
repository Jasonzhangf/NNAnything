#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, copyFile, lstat, mkdir, realpath, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { assertNonAdhocSigned } from "../../scripts/lib/macos-codesign.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "../..");
const IN_GEMINI_SANDBOX = homedir().includes("/.gemini/");
const DEFAULT_FLYWHEEL_INTERVAL_SEC = 7200;

function resolveRealUserHome() {
  if (process.env.NN_CODE_USER_HOME && existsSync(process.env.NN_CODE_USER_HOME)) {
    return resolve(process.env.NN_CODE_USER_HOME);
  }
  const h = homedir();
  const marker = "/.gemini/";
  const idx = h.indexOf(marker);
  if (idx > 0) {
    const candidate = h.slice(0, idx);
    if (existsSync(candidate)) return candidate;
  }
  return h;
}

const USER_HOME = resolveRealUserHome();

const DEFAULT_FOUNDRY_DIR = "/Volumes/Intel/nn-code-foundry";

function parseArgs(argv) {
  const defaultFoundry =
    process.env.NN_CODE_FOUNDRY_DIR ||
    (!process.env.NN_CODE_USER_HOME && existsSync(join(DEFAULT_FOUNDRY_DIR, "operators"))
      ? DEFAULT_FOUNDRY_DIR
      : null);
  const opts = {
    binDir: process.env.NN_CODE_INSTALL_DIR || join(USER_HOME, ".local", "bin"),
    nnNodeHome: process.env.NN_CODE_HOME || join(USER_HOME, ".nn-node"),
    foundryDir: defaultFoundry,
    intervalSec: Number(process.env.NN_CODE_FLYWHEEL_INTERVAL_SEC || DEFAULT_FLYWHEEL_INTERVAL_SEC) || DEFAULT_FLYWHEEL_INTERVAL_SEC,
    skipBuild: false,
    installSkill: true,
    startDaemon: true,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--skip-build") opts.skipBuild = true;
    else if (arg === "--no-skill") opts.installSkill = false;
    else if (arg === "--no-daemon") opts.startDaemon = false;
    else if (arg === "--no-foundry-sync") opts.foundryDir = null;
    else if (arg === "--foundry-dir" && argv[i + 1]) {
      opts.foundryDir = resolve(argv[i + 1]);
      i += 1;
    } else if (arg === "--interval-sec" && argv[i + 1]) {
      opts.intervalSec = Math.max(1, Number(argv[i + 1]) || DEFAULT_FLYWHEEL_INTERVAL_SEC);
      i += 1;
    } else if (arg === "--bin-dir" && argv[i + 1]) {
      opts.binDir = resolve(argv[i + 1]);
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
    // linkPath does not exist yet
  }
  await symlink(target, linkPath);
}

function renderLaunchAgentPlist(nnCodeBin, dbPath, modelPath, intervalSec, nnNodeHome, autoFoundryDir) {
  const autoFoundryEntry = autoFoundryDir
    ? `\n    <key>NN_CODE_AUTO_FOUNDRY_DIR</key>\n    <string>${autoFoundryDir}</string>`
    : "";
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.nnanything.nn-code-flywheel</string>
  <key>ProgramArguments</key>
  <array>
    <string>${nnCodeBin}</string>
    <string>flywheel</string>
    <string>tick</string>
    <string>--db-path</string>
    <string>${dbPath}</string>
    <string>--base-model</string>
    <string>${modelPath}</string>
    <string>--scheduled</string>
    <string>--promote-local</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${join(nnNodeHome, "bin")}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:${dirname(nnCodeBin)}</string>
    <key>NN_CODE_USER_HOME</key>
    <string>${USER_HOME}</string>${autoFoundryEntry}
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
  const env = { ...process.env, NN_CODE_USER_HOME: USER_HOME, NN_CODE_HOME: opts.nnNodeHome };
  if (!env.RUSTUP_HOME && existsSync(join(USER_HOME, ".rustup"))) {
    env.RUSTUP_HOME = join(USER_HOME, ".rustup");
  }
  if (!env.CARGO_HOME && existsSync(join(USER_HOME, ".cargo"))) {
    env.CARGO_HOME = join(USER_HOME, ".cargo");
  }

  if (!opts.skipBuild) {
    execFileSync("npm", ["run", "build"], { cwd: REPO_ROOT, stdio: "inherit", env });
  }

  await mkdir(opts.binDir, { recursive: true });
  const nnNodeBinDir = join(opts.nnNodeHome, "bin");
  await mkdir(nnNodeBinDir, { recursive: true });
  const ext = process.platform === "win32" ? ".exe" : "";
  const bins = [`nn-code${ext}`, `nn-infer${ext}`];
  const installedBins = {};

  for (const name of bins) {
    const src = join(REPO_ROOT, "dist", "bin", name);
    assertNonAdhocSigned(src, env);
    const dest = join(opts.binDir, name);
    const nnNodeDest = join(nnNodeBinDir, name);
    const staging = `${nnNodeDest}.${process.pid}`;
    try {
      await copyFile(src, staging);
      await chmod(staging, 0o755);
      await rename(staging, nnNodeDest);
    } finally {
      await rm(staging, { force: true });
    }
    assertNonAdhocSigned(nnNodeDest, env);
    if (resolve(nnNodeDest) !== resolve(dest)) {
      await replaceSymlink(nnNodeDest, dest);
    }
    installedBins[name] = { canonical: nnNodeDest, link: dest, target: nnNodeDest };
  }

  const modelsDir = join(opts.nnNodeHome, "models");
  await mkdir(modelsDir, { recursive: true });
  const srcModelBin = join(REPO_ROOT, "dist", "models", "nn-code-policy.nnbin");
  const srcModelPkg = join(REPO_ROOT, "dist", "models", "nn-code-policy.package.json");
  const destModelBin = join(modelsDir, "nn-code-policy.nnbin");
  const destModelPkg = join(modelsDir, "nn-code-policy.package.json");

  const nnCodeInstalledBin = join(opts.binDir, `nn-code${ext}`);
  if (!existsSync(srcModelBin)) {
    execFileSync(
      nnCodeInstalledBin,
      ["flywheel", "bootstrap", "--out", srcModelBin, "--package-out", srcModelPkg],
      { cwd: REPO_ROOT, stdio: "inherit", env: { ...env, NN_CODE_NO_AUTO_DAEMON: "1" } },
    );
  }
  await copyFile(srcModelBin, destModelBin);
  if (existsSync(srcModelPkg)) {
    await copyFile(srcModelPkg, destModelPkg);
  }

  const chipsDir = join(modelsDir, "chips");
  let modularChipsSync = null;
  if (opts.foundryDir && existsSync(join(opts.foundryDir, "operators"))) {
    await mkdir(chipsDir, { recursive: true });
    const syncRaw = execFileSync(
      nnCodeInstalledBin,
      ["flywheel", "sync-chips", "--foundry-dir", opts.foundryDir, "--chips-dir", chipsDir],
      { cwd: REPO_ROOT, encoding: "utf8", env: { ...env, NN_CODE_NO_AUTO_DAEMON: "1" } },
    ).trim();
    modularChipsSync = JSON.parse(syncRaw);
  }

  const dbPath = join(opts.nnNodeHome, "nn_code_state.sqlite3");

  const plistContent = renderLaunchAgentPlist(
    nnCodeInstalledBin,
    dbPath,
    destModelBin,
    opts.intervalSec,
    opts.nnNodeHome,
    opts.foundryDir || DEFAULT_FOUNDRY_DIR,
  );
  const stagedPlistPath = join(opts.nnNodeHome, "com.nnanything.nn-code-flywheel.plist");
  await writeFile(stagedPlistPath, plistContent, "utf8");
  let launchAgentPlist = stagedPlistPath;
  if (!IN_GEMINI_SANDBOX && process.platform === "darwin") {
    try {
      const laDir = join(USER_HOME, "Library", "LaunchAgents");
      await mkdir(laDir, { recursive: true });
      const laTarget = join(laDir, "com.nnanything.nn-code-flywheel.plist");
      await writeFile(laTarget, plistContent, "utf8");
      launchAgentPlist = laTarget;
    } catch {
      // Keep staged plist in ~/.nn-node if ~/Library/LaunchAgents is restricted
    }
  }

  let daemonStatus = null;
  if (opts.startDaemon) {
    execFileSync(
      nnCodeInstalledBin,
      ["flywheel", "daemon", "stop", "--db-path", dbPath],
      { cwd: REPO_ROOT, encoding: "utf8", env: { ...env, NN_CODE_NO_AUTO_DAEMON: "1" } },
    );
    const daemonStartRaw = execFileSync(
      nnCodeInstalledBin,
      [
        "flywheel",
        "daemon",
        "start",
        "--db-path",
        dbPath,
        "--base-model",
        destModelBin,
        "--interval-sec",
        String(opts.intervalSec),
      ],
      { cwd: REPO_ROOT, encoding: "utf8", env: { ...env, NN_CODE_NO_AUTO_DAEMON: "1" } },
    ).trim();
    daemonStatus = JSON.parse(daemonStartRaw);
  }

  const tableStatusRaw = execFileSync(
    nnCodeInstalledBin,
    ["table", "status", "--db-path", dbPath],
    { cwd: REPO_ROOT, encoding: "utf8", env },
  ).trim();

  const installedSkills = [];
  if (opts.installSkill) {
    const skillSrc = join(REPO_ROOT, "docs", "skills", "nn-code");
    const skillTargets = [
      join(USER_HOME, ".agents", "skills", "nn-code"),
      join(USER_HOME, ".codex", "skills", "nn-code"),
      ...(!IN_GEMINI_SANDBOX ? [join(USER_HOME, ".gemini", "config", "skills", "nn-code")] : []),
    ];
    const seenRealDirs = new Set();
    for (const dir of skillTargets) {
      await mkdir(dir, { recursive: true });
      const realDir = await realpath(dir).catch(() => dir);
      if (!seenRealDirs.has(realDir)) {
        for (const file of ["repository-table.md", "SKILL.md"]) {
          await copyFile(join(skillSrc, file), join(dir, file));
        }
        seenRealDirs.add(realDir);
      }
      installedSkills.push(join(dir, "SKILL.md"));
    }
  }

  process.stdout.write(
    `${JSON.stringify(
      {
        status: "ok",
        repoRoot: REPO_ROOT,
        userHome: USER_HOME,
        binDir: opts.binDir,
        installedBins,
        installedModel: destModelBin,
        installedChipsDir: chipsDir,
        modularChipsSync,
        unifiedSqliteDb: dbPath,
        launchAgentPlist,
        flywheelDaemon: daemonStatus,
        tableStatus: JSON.parse(tableStatusRaw),
        installedSkills,
      },
      null,
      2,
    )}\n`,
  );
}

main().catch(err => {
  process.stderr.write(`${err instanceof Error ? err.stack || err.message : String(err)}\n`);
  process.exitCode = 1;
});
