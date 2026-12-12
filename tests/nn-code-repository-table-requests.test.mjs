import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

const exec = promisify(execFile);
const bin = process.env.NN_CODE_TABLE_TEST_BIN ?? fileURLToPath(new URL("../dist/bin/nn-code", import.meta.url));

test("index CLI and API receipts share SQLite, preserve errors and reject retired arguments", { timeout: 40000 }, async () => {
  const temp = await mkdtemp("/tmp/nn-table-req-");
  const repo = join(temp, "code");
  const dbPath = join(temp, "state.sqlite3");
  const env = { ...process.env, NN_CODE_NO_AUTO_DAEMON: "1", NN_CODE_HOME: temp,
    NN_CODE_TABLE_HOME: join(temp, "data"), NN_CODE_DB_PATH: dbPath };
  async function run(args, environment = env) {
    const r = await exec(bin, args, { env: environment, timeout: 20000 }).catch(error => {
      if (typeof error.code !== "number") throw error;
      return error;
    });
    return { exit: r.code ?? 0, body: JSON.parse(r.stdout), stderr: r.stderr };
  }
  const table = (...args) => run(["table", "index", ...args, "--repo", repo]);
  const api = (socketPath, path) => new Promise((resolve, reject) => {
    request({ socketPath, path, agent: false }, res => {
      let text = "";
      res.setEncoding("utf8").on("data", chunk => { text += chunk; });
      res.on("error", reject);
      res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(text) }));
    }).on("error", reject).end();
  });
  let sql;
  function recorded(body) {
    assert.match(body.runId, /^nn-code-[\w-]+$/);
    const row = sql.prepare("SELECT request_json,response_json FROM repository_index_requests WHERE run_id=?").get(body.runId);
    assert.deepEqual(JSON.parse(row.response_json), body);
    return JSON.parse(row.request_json);
  }
  try {
    await mkdir(repo);
    await exec("git", ["init", "-q", repo]);
    await writeFile(join(repo, "main.ts"), 'import { value } from "./target.js";\nexport const result = value;\n');
    await writeFile(join(repo, "target.ts"), "export const value = 1;\n");
    const offline = await table("status");
    assert.equal(offline.exit, 2);
    assert.equal(offline.body.code, "TABLE_SERVICE_OFFLINE");
    sql = new DatabaseSync(dbPath);
    assert.equal(recorded(offline.body).exitCode, 2);
    const started = await table("build");
    assert.equal(started.exit, 0, JSON.stringify(started));
    assert.equal(recorded(started.body).transport, "cli");
    let status;
    const deadline = Date.now() + 15000;
    do {
      status = await table("status");
      assert.notEqual(status.body.status, "failed", JSON.stringify(status));
      if (status.body.status === "ready") break;
      await setTimeout(80);
    } while (Date.now() < deadline);
    assert.equal(status.body.status, "ready");
    const found = await table("query", "--file", "main.ts", "--kind", "imports");
    assert.equal(found.exit, 0);
    assert.deepEqual(found.body.rows.map(row => row.to), ["target.ts"]);
    assert.equal(recorded(found.body).transport, "cli");
    const apiRecord = sql.prepare("SELECT request_json FROM repository_index_requests WHERE run_id=?").get(found.body.apiRunId);
    assert.equal(JSON.parse(apiRecord.request_json).relatedRunId, found.body.runId);
    for (const args of [
      ["query", "--file", "main.ts", "--file", "target.ts"],
      ["query", "--current"], ["build", "--unknown"], ["ensure"], ["forget"],
    ]) {
      const invalid = await table(...args);
      assert.equal(invalid.exit, 4, JSON.stringify(invalid));
      assert.equal(invalid.body.code, "TABLE_ARGUMENTS_INVALID");
      assert.equal(recorded(invalid.body).exitCode, 4);
    }
    const direct = await api(started.body.socket, "/v1/query?file=main.ts&kind=imports");
    assert.deepEqual(direct.body.rows, found.body.rows);
    assert.equal(recorded(direct.body).transport, "api");
    for (const path of ["/v1/query?unknown=1", "/v1/query?file=main.ts&file=target.ts", "/v1/query?current=true"]) {
      const invalid = await api(started.body.socket, path);
      assert.equal(invalid.status, 400);
      assert.equal(invalid.body.code, "QUERY_INVALID");
      assert.equal(recorded(invalid.body).httpStatus, 400);
    }
    sql.exec(`CREATE TRIGGER request_fixture BEFORE INSERT ON repository_index_requests
      BEGIN SELECT RAISE(ABORT, 'request fixture'); END;`);
    const denied = await table("status");
    assert.equal(denied.exit, 0);
    assert.equal(denied.body.logError.code, "LOG_WRITE_FAILED");
    assert.equal(denied.body.apiLogError.code, "LOG_WRITE_FAILED");
    assert.match(denied.stderr, /request fixture/);
    sql.exec("DROP TRIGGER request_fixture");
  } finally {
    await table("stop");
    sql?.close();
    await rm(temp, { recursive: true, force: true });
  }
});
