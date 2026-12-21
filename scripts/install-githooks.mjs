#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { accessSync, constants, existsSync } from "node:fs";
import { resolve } from "node:path";

const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
const hook = resolve(root, ".githooks", "pre-commit");
if (!existsSync(hook)) {
  throw new Error(`Missing hook file: ${hook}`);
}
accessSync(hook, constants.X_OK);
execFileSync("git", ["config", "core.hooksPath", ".githooks"], { cwd: root, stdio: "inherit" });
const configured = execFileSync("git", ["config", "--get", "core.hooksPath"], { cwd: root, encoding: "utf8" }).trim();
console.log(JSON.stringify({ ok: configured === ".githooks", hooksPath: configured, hook }));
