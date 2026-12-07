import { spawnSync } from "node:child_process";
import { Script } from "node:vm";

export function checkJavaScriptSyntax(text: string, moduleOnly: boolean): { reason: string; diagnostic: string } | null {
  if (!moduleOnly) {
    try {
      new Script(text);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      return { reason: "javascript_script_syntax_rejected", diagnostic: error.message };
    }
  }
  const check = spawnSync(process.execPath, ["--check", "--input-type=module"], {
    input: text, encoding: "utf8", timeout: 5000, env: { ...process.env, NODE_OPTIONS: "" },
  });
  if (check.error) return { reason: "javascript_syntax_check_unavailable", diagnostic: check.error.message };
  return check.status === 0 ? null
    : { reason: "javascript_module_syntax_rejected", diagnostic: check.stderr.trim() || String(check.signal) };
}
