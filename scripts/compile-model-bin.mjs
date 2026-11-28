#!/usr/bin/env node
import { mkdir, readdir } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { compileUnifiedModelFileToBinary } from "../dist/training/binary-model.js";

const args = process.argv.slice(2);
if (args.length < 2) {
  console.error("Usage: node scripts/compile-model-bin.mjs <in-package.json|in-dir> <out.nnbin|out-dir>");
  process.exit(1);
}

const inputPath = resolve(args[0]);
const outputPath = resolve(args[1]);

if (inputPath.endsWith(".json")) {
  const res = await compileUnifiedModelFileToBinary(inputPath, outputPath);
  console.log(JSON.stringify(res));
} else {
  await mkdir(outputPath, { recursive: true });
  const entries = (await readdir(inputPath)).filter((f) => f.endsWith(".package.json"));
  const compiled = [];
  for (const file of entries) {
    const outFile = join(outputPath, basename(file).replace(/\.package\.json$/, ".nnbin"));
    compiled.push(await compileUnifiedModelFileToBinary(join(inputPath, file), outFile));
  }
  console.log(JSON.stringify({ compiledCount: compiled.length, compiled }, null, 2));
}
