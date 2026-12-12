import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const observer = fileURLToPath(new URL("./audit-python.py", import.meta.url));

export async function observePython({ file, source, names }) {
  const process = spawnSync("python3", ["-I", "-B", observer], {
    input: JSON.stringify({ file, source, names }), encoding: "utf8",
    timeout: 10_000, maxBuffer: 8 * 1024 * 1024,
  });
  if (process.status === 0) return JSON.parse(process.stdout);
  return {
    declarations: [], calls: [],
    gaps: [{ file, code: "AUDIT_PYTHON_OBSERVER_FAILED", detail: process.error?.message ?? process.stderr.trim() }],
  };
}
