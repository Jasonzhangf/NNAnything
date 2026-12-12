#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, copyFile, lstat, mkdir, symlink, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "../..");
const IN_GEMINI_SANDBOX = homedir().includes("/.gemini/");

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

function parseArgs(argv) {
  const opts = {
    binDir: process.env.NN_CODE_INSTALL_DIR || join(USER_HOME, ".local", "bin"),
    nnNodeHome: process.env.NN_CODE_HOME || join(USER_HOME, ".nn-node"),
    skipBuild: false,
    installSkill: true,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--skip-build") opts.skipBuild = true;
    else if (arg === "--no-skill") opts.installSkill = false;
    else if (arg === "--bin-dir" && argv[i + 1]) {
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
  const ext = process.platform === "win32" ? ".exe" : "";
  const bins = [`nn-code${ext}`, `nn-infer${ext}`];
  const installedBins = {};

  for (const name of bins) {
    const src = join(REPO_ROOT, "dist", "bin", name);
    const dest = join(opts.binDir, name);
    await chmod(src, 0o755);
    await replaceSymlink(src, dest);
    installedBins[name] = { link: dest, target: src };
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
      { cwd: REPO_ROOT, stdio: "inherit", env },
    );
  }
  await copyFile(srcModelBin, destModelBin);
  if (existsSync(srcModelPkg)) {
    await copyFile(srcModelPkg, destModelPkg);
  }

  const dbPath = join(opts.nnNodeHome, "nn_code_state.sqlite3");
  const tableStatusRaw = execFileSync(
    nnCodeInstalledBin,
    ["table", "status", "--db-path", dbPath],
    { cwd: REPO_ROOT, encoding: "utf8", env },
  ).trim();

  const installedSkills = [];
  if (opts.installSkill) {
    const skillSrc = join(REPO_ROOT, "docs", "skills", "nn-code", "SKILL.md");
    const skillTargets = [
      join(USER_HOME, ".agents", "skills", "nn-code"),
      join(USER_HOME, ".codex", "skills", "nn-code"),
      ...(!IN_GEMINI_SANDBOX ? [join(USER_HOME, ".gemini", "config", "skills", "nn-code")] : []),
    ];
    for (const dir of skillTargets) {
      await mkdir(dir, { recursive: true });
      const dest = join(dir, "SKILL.md");
      await copyFile(skillSrc, dest);
      installedSkills.push(dest);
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
        unifiedSqliteDb: dbPath,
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
