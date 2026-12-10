import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout } from "node:timers/promises";
import test from "node:test";
import { promisify } from "node:util";

const exec = promisify(execFile);
const cli = fileURLToPath(new URL("../application/repository-table/cli.mjs", import.meta.url));
const bin = process.env.NN_CODE_TABLE_TEST_BIN;
const logBin = process.env.NN_CODE_TABLE_LOG_BIN;
const extractor = process.env.NN_CODE_TABLE_EXTRACTOR
  ?? join(homedir(), ".agents/skills/table-driven-architecture/scripts/table_tool.py");

test("table requests record successful queries, command errors, and socket denial", {
  skip: process.platform === "win32" || !existsSync(extractor) || !(bin || logBin),
  timeout: 45000,
}, async () => {
  const temp = await mkdtemp("/tmp/nn-table-requests-");
  const repo = join(temp, "code");
  const log = join(temp, "nested", "audit", "logs");
  const env = { ...process.env, NN_CODE_HOME: "alias/../audit",
    NN_CODE_TABLE_HOME: join(temp, "table"), NN_CODE_TABLE_EXTRACTOR: extractor };
  delete env.NN_CODE_LOG_DIR;
  delete env.NN_CODE_SAMPLE_DIR;
  const command = [bin ?? process.execPath, bin ? "table" : cli];
  const run = async (args, { sandbox = false, environment = env } = {}) => {
    const call = sandbox
      ? ["/usr/bin/sandbox-exec", "-p", "(version 1) (allow default) (deny network-outbound)", ...command, ...args]
      : [...command, ...args];
    const [file, ...operands] = call;
    const r = await exec(file, operands, { cwd: temp, env: environment, timeout: 20000 }).catch(error => error);
    return { exit: r.code ?? 0, body: JSON.parse(r.stdout), stderr: r.stderr };
  };
  const api = (socketPath, path) => new Promise((resolve, reject) => {
    request({ socketPath, path, agent: false }, res => {
      let text = "";
      res.setEncoding("utf8").on("data", chunk => { text += chunk; });
      res.on("error", reject);
      res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(text) }));
    }).on("error", reject).end();
  });
  const read = async body => {
    assert.match(body.runId, /^nn-code-\d+-\d+$/);
    const dir = join(log, body.runId);
    const recorded = JSON.parse(await readFile(join(dir, "response.json"), "utf8"));
    assert.deepEqual(recorded, body);
    assert.equal(await readFile(join(dir, "candidates.jsonl"), "utf8"), "");
    return JSON.parse(await readFile(join(dir, "request.json"), "utf8"));
  };
  try {
    await mkdir(join(temp, "nested", "child"), { recursive: true });
    await symlink(join(temp, "nested", "child"), join(temp, "alias"), "dir");
    await mkdir(repo);
    await exec("git", ["init", "-q", repo]);
    await writeFile(join(repo, "main.ts"), 'import { value } from "./target.js";\nexport const result = value;\n');
    await writeFile(join(repo, "target.ts"), "export const value = 1;\n");

    const offline = await run(["status", "--repo", repo]);
    assert.equal(offline.exit, 2);
    assert.equal(offline.body.code, "TABLE_SERVICE_OFFLINE");
    assert.equal((await read(offline.body)).exitCode, 2);

    const started = await run(["ensure", "--repo", repo]);
    assert.equal(started.exit, 0, JSON.stringify(started));
    assert.equal((await read(started.body)).transport, "cli");
    assert.equal((await stat(started.body.socket)).mode & 0o077, 0);
    const until = Date.now() + 10000;
    let state;
    do {
      state = await run(["status", "--repo", repo]);
      assert.notEqual(state.body.status, "failed", JSON.stringify(state));
      if (state.body.status === "ready") break;
      await setTimeout(100);
    } while (Date.now() < until);
    assert.equal(state.body.status, "ready");

    const args = ["query", "--repo", repo, "--path", "main.ts", "--kind", "imports"];
    const found = await run(args);
    assert.equal(found.exit, 0, JSON.stringify(found));
    assert.deepEqual(found.body.rows.map(row => row.to), ["target.ts"]);
    assert.deepEqual((await read(found.body)).argv, ["table", ...args]);
    const apiRecord = JSON.parse(await readFile(join(log, found.body.apiRunId, "request.json"), "utf8"));
    assert.equal(apiRecord.relatedRunId, found.body.runId);

    for (const invalidArgs of [
      [...args, "--file", "target.ts"],
      ["query", "--repo", repo, "--file", "main.ts", "--file", "target.ts"],
      ["query", "--made-up", "--help"],
    ]) {
      const invalid = await run(invalidArgs);
      assert.equal(invalid.exit, 4);
      assert.equal(invalid.body.code, "TABLE_ARGUMENTS_INVALID");
      assert.equal((await read(invalid.body)).exitCode, 4);
    }
    const direct = await api(started.body.socket, "/v1/query?file=main.ts&kind=imports");
    assert.equal(direct.status, 200);
    assert.deepEqual(direct.body.rows, found.body.rows);
    assert.equal((await read(direct.body)).transport, "api");
    for (const target of ["/v1/query?unknown=1", "/v1/query?file=main.ts&file=target.ts"]) {
      const rejected = await api(started.body.socket, target);
      assert.equal(rejected.status, 400);
      assert.equal(rejected.body.code, "QUERY_INVALID");
      assert.equal((await read(rejected.body)).httpStatus, 400);
    }

    if (process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec")) {
      const denied = await run(["status", "--repo", repo], { sandbox: true });
      assert.equal(denied.exit, 4, JSON.stringify(denied));
      assert.equal(denied.body.code, "TABLE_SOCKET_ACCESS_DENIED");
      assert.match(denied.body.errno, /^(EPERM|EACCES)$/);
      assert.equal(denied.body.socket, started.body.socket);
      assert.equal((await read(denied.body)).exitCode, 4);
    }

    const logFile = join(temp, "not-a-directory");
    await writeFile(logFile, "");
    const writeDenied = await run(["status", "--repo", repo], {
      environment: { ...env, NN_CODE_LOG_DIR: logFile },
    });
    assert.equal(writeDenied.exit, 0);
    assert.equal(writeDenied.body.status, "ready");
    assert.equal(writeDenied.body.logError.code, "LOG_WRITE_FAILED");
    assert.match(writeDenied.stderr, /LOG_WRITE_FAILED/);
  } finally {
    await run(["forget", "--repo", repo]).catch(() => {});
    await rm(temp, { recursive: true, force: true });
  }
});
