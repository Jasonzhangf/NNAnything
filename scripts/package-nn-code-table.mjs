import { access, cp, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const root = fileURLToPath(new URL("..", import.meta.url));
const { values } = parseArgs({
  options: { release: { type: "string" }, native: { type: "string" }, extractor: { type: "string" } },
});
if (!values.release || !values.native) {
  throw new Error("Usage: node scripts/package-nn-code-table.mjs --release <new-dir> --native <existing-native-nn-code>");
}
const release = resolve(values.release);
const alreadyPresent = await lstat(release).then(() => true, error => {
  if (error.code === "ENOENT") return false;
  throw error;
});
if (alreadyPresent) throw new Error("Release path already exists: " + release);
const native = await realpath(values.native);
const nativeRoot = resolve(dirname(native), "../..");
const extractor = resolve(values.extractor ?? join(homedir(), ".agents/skills/table-driven-architecture/scripts/table_tool.py"));
const runner = join(root, "application/repository-table");
const tableEngine = join(root, "dist/core/table-engine.js");
const nativeAssets = ["model-catalog.json", "models", "node_modules"];
await Promise.all([native, extractor, tableEngine, ...nativeAssets.map(path => join(nativeRoot, path))].map(path => access(path)));

await mkdir(dirname(release), { recursive: true });
const stage = await mkdtemp(join(dirname(release), "." + basename(release) + "-"));
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
try {
  await mkdir(join(stage, "dist/bin"), { recursive: true });
  await mkdir(join(stage, "dist/core"), { recursive: true });
  await mkdir(join(stage, "application"), { recursive: true });
  for (const asset of nativeAssets) await symlink(join(nativeRoot, asset), join(stage, asset));
  await cp(runner, join(stage, "application/repository-table"), { recursive: true });
  await cp(extractor, join(stage, "application/repository-table/extractor.py"));
  await cp(tableEngine, join(stage, "dist/core/table-engine.js"));
  const baseSkill = (await readFile(join(nativeRoot, "SKILL.md"), "utf8")).trimEnd().split("\n");
  const description = baseSkill.findIndex(line => line.startsWith("description:"));
  if (baseSkill[0] !== "---" || description < 0) throw new Error("Missing nn-code Skill front matter in the native release");
  baseSkill[description] += " 核对工作区关系表、静态依赖或已有规则时，必须先用 nn-code table。";
  const menu = baseSkill.indexOf("| 想知道什么 | 首个命令 |");
  if (menu !== -1) {
    baseSkill.splice(menu + 2, 0, '| 工作区的静态依赖、文件声明、源码规则表或工程地图 | `nn-code table query --repo "$REPO" --file "$FILE" --current`。首次先运行 `ensure`。 |');
  }
  const tableSkill = await readFile(join(root, "docs/skills/nn-code/repository-table.md"), "utf8");
  const details = tableSkill.indexOf("\n## 工作区关系表\n");
  const quickStart = baseSkill.indexOf("## 从当前安装取得模型");
  if (details < 0 || quickStart < 0) throw new Error("Missing nn-code Skill usage sections");
  baseSkill.splice(quickStart, 0, tableSkill.slice(0, details).trimEnd(), "");
  await writeFile(join(stage, "SKILL.md"), baseSkill.join("\n") + "\n" + tableSkill.slice(details));
  await writeFile(join(stage, "package.json"), '{"type":"module"}\n');
  const launch = [
    "#!/bin/sh",
    'case "$1" in',
    "  table)",
    "    shift",
    '    if [ -z "${NN_CODE_TABLE_EXTRACTOR+x}" ]; then',
    "      export NN_CODE_TABLE_EXTRACTOR=" + quote(join(release, "application/repository-table/extractor.py")),
    "    fi",
    '    exec node ' + quote(join(release, "application/repository-table/cli.mjs")) + ' "$@" ;;',
    '  *) exec ' + quote(native) + ' "$@" ;;',
    "esac\n",
  ].join("\n");
  await writeFile(join(stage, "dist/bin/nn-code"), launch, { mode: 0o755 });
  await rename(stage, release);
} finally {
  await rm(stage, { recursive: true, force: true });
}
process.stdout.write(JSON.stringify({ binary: join(release, "dist/bin/nn-code"), native, release }) + "\n");
