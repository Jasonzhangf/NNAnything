import { createReadStream } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";

export function repoRelative(root: string, file: string): string | null {
  const rel = relative(root, file);
  return rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel) ? null : rel.split(sep).join("/");
}

/** Read a bounded source snapshot, using one extra byte to detect truncation. */
export async function readSourceWithinLimit(file: string, limit: number): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  for await (const chunk of createReadStream(file, { end: limit })) chunks.push(chunk);
  const source = Buffer.concat(chunks);
  return source.byteLength <= limit ? source : null;
}
