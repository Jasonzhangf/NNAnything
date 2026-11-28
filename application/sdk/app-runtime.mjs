import { spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import {
  connectNativeInferHttpClient,
  startNativeInferHttpServer,
} from "../native-infer-client.mjs";

export async function writeStageJson(filePath, data) {
  const abs = resolve(filePath);
  await mkdir(dirname(abs), { recursive: true });
  await writeFile(abs, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  return abs;
}

/**
 * Standardizes `nn-infer` connection (either an external REST URL or a managed local server).
 */
export async function openAppInferClient(modelDirOrUrl, options = {}) {
  const isHttp = /^https?:\/\//i.test(modelDirOrUrl);
  const client = isHttp
    ? connectNativeInferHttpClient(modelDirOrUrl)
    : await startNativeInferHttpServer(modelDirOrUrl, options);
  return {
    baseUrl: client.baseUrl,
    health: () => client.health(),
    listModels: () => client.listModels(),
    decide: (modelName, payload) => client.decide(modelName, payload),
    scoreOne: (modelName, vec64) => client.scoreOne(modelName, vec64),
    scoreBatch: (modelName, vecs64) => client.scoreBatch(modelName, vecs64),
    close() {
      if (!isHttp && typeof client.close === "function") {
        client.close();
      }
    },
  };
}

/**
 * Standardizes launching an `application/` script:
 * - If already inside `ego-browser nodejs` (`globalThis.taskSpace` exists), runs `mainFn(taskSpace, claimTaskSpace)`.
 * - If invoked from plain `node app.mjs -- ...`, re-execs `ego-browser nodejs` transparently with the script & args!
 */
export async function runWithEgoBrowser(scriptUrlOrPath, argv, mainFn) {
  if (typeof globalThis.taskSpace === "function") {
    return mainFn({
      taskSpace: globalThis.taskSpace,
      claimTaskSpace: globalThis.claimTaskSpace,
      takeOverTaskSpace: globalThis.takeOverTaskSpace,
      profiles: globalThis.profiles,
      listTaskSpaces: globalThis.listTaskSpaces,
    });
  }

  const bootstrap = `
    process.argv = ${JSON.stringify(["node", resolve(scriptUrlOrPath), ...argv])};
    await import(${JSON.stringify(resolve(scriptUrlOrPath))});
  `;
  const code = await new Promise((resolveCode, reject) => {
    const child = spawn("ego-browser", ["nodejs", "-e", bootstrap], {
      stdio: "inherit",
    });
    child.on("error", reject);
    child.on("exit", (c) => resolveCode(c ?? 1));
  });
  if (code !== 0) {
    process.exitCode = code;
  }
  return null;
}
