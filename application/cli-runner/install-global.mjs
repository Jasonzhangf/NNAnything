#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { chmod, copyFile, lstat, mkdir, symlink, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "../..");

function parseArgs(argv) {
  const opts = {
    binDir: process.env.NN_CODE_INSTALL_DIR || join(homedir(), ".local", "bin"),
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
  if (!opts.skipBuild) {
    execFileSync("npm", ["run", "build"], { cwd: REPO_ROOT, stdio: "inherit" });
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

  const installedSkills = [];
  if (opts.installSkill) {
    const skillSrc = join(REPO_ROOT, "docs", "skills", "nn-code", "SKILL.md");
    const skillTargets = [
      join(homedir(), ".gemini", "config", "skills", "nn-code"),
      join(homedir(), ".codex", "skills", "nn-code"),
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
        binDir: opts.binDir,
        installedBins,
        installedSkills,
        nnNodeHome: process.env.NN_CODE_HOME || join(homedir(), ".nn-node"),
      },
      null,
      2,
    )}\n`,
  );
}

main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.stack || err.message : String(err)}\n`);
  process.exitCode = 1;
});
