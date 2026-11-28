import { execFileSync, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { resolve } from "node:path";

const DEFAULT_BIN_PATH = resolve(
  import.meta.dirname,
  "../dist/bin",
  process.platform === "win32" ? "nn-infer.exe" : "nn-infer",
);

/** Inspect metadata of a compiled .nnbin release model using the standalone native engine. */
export function inspectBinaryModel(modelBinPath, binPath = DEFAULT_BIN_PATH) {
  const out = execFileSync(binPath, ["--info", resolve(modelBinPath)], { encoding: "utf8" });
  return JSON.parse(out.trim());
}

/**
 * Persistent application-side client wrapping one independent `nn-infer --serve <model.nnbin>` process.
 * Keeps application orchestration strictly separated from binary model weights and native inference.
 */
export function openNativeInferSession(modelBinPath, binPath = DEFAULT_BIN_PATH) {
  const child = spawn(binPath, ["--serve", resolve(modelBinPath)], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  const rl = createInterface({ input: child.stdout });
  const pending = [];
  let stderr = "";

  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString("utf8");
  });

  rl.on("line", (line) => {
    const waiter = pending.shift();
    if (!waiter) return;
    try {
      const parsed = JSON.parse(line);
      if (parsed.error) waiter.reject(new Error(parsed.error));
      else waiter.resolve(parsed);
    } catch (err) {
      waiter.reject(err);
    }
  });

  child.on("exit", (code) => {
    while (pending.length > 0) {
      pending.shift().reject(new Error(`nn-infer exited with code ${code}: ${stderr}`));
    }
  });

  function send(payload) {
    return new Promise((resolvePromise, rejectPromise) => {
      pending.push({ resolve: resolvePromise, reject: rejectPromise });
      child.stdin.write(`${JSON.stringify(payload)}\n`);
    });
  }

  return {
    async scoreOne(vector64) {
      const res = await send({ input: vector64 });
      return res.score;
    },
    async scoreBatch(vectors64) {
      const res = await send({ inputs: vectors64 });
      return res.scores;
    },
    close() {
      rl.close();
      child.stdin.end();
      child.kill();
    },
  };
}
