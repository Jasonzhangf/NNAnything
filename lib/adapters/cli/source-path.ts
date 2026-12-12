import { createReadStream } from "node:fs";
import { spawnSync } from "node:child_process";
import { isAbsolute, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

export function repoRelative(root: string, file: string): string | null {
  const rel = relative(root, file);
  return rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel) ? null : rel.split(sep).join("/");
}

/** Read without following any ancestor symlink, through the native command's directory handles. */
export function readConfinedSource(canonicalRoot: string, file: string): Buffer {
  const executable = fileURLToPath(new URL(process.platform === "win32" ? "../../bin/nn-code.exe" : "../../bin/nn-code", import.meta.url));
  const result = spawnSync(executable, ["__read_confined_source", canonicalRoot, file], {
    maxBuffer: 8 * 1024 * 1024 + 4096, timeout: 5000, stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.error !== undefined || result.status !== 0) {
    throw new TypeError(result.error?.message ?? result.stderr.toString("utf8").trim());
  }
  return result.stdout;
}

/** Read a bounded source snapshot, using one extra byte to detect truncation. */
export async function readSourceWithinLimit(file: string, limit: number): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  for await (const chunk of createReadStream(file, { end: limit })) chunks.push(chunk);
  const source = Buffer.concat(chunks);
  return source.byteLength <= limit ? source : null;
}
