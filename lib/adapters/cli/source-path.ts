import { isAbsolute, relative, sep } from "node:path";

export function repoRelative(root: string, file: string): string | null {
  const rel = relative(root, file);
  return rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel) ? null : rel.split(sep).join("/");
}
