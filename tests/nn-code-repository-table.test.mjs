import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { access, mkdtemp, mkdir, readFile, rename, rm, stat, unlink, utimes, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import test from "node:test";

const exec = promisify(execFile);
const entry = fileURLToPath(new URL("../application/repository-table/cli.mjs", import.meta.url));
const installed = process.env.NN_CODE_TABLE_TEST_BIN;
const extractor = process.env.NN_CODE_TABLE_EXTRACTOR
  ?? join(homedir(), ".agents/skills/table-driven-architecture/scripts/table_tool.py");
const canRun = process.platform !== "win32" && await access(extractor).then(() => true, () => false);

async function condition(check, description, timeout = 12000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await setTimeout(80);
  }
  assert.fail(description);
}

function api(socketPath, path) {
  return new Promise((resolve, reject) => {
    request({ socketPath, path, agent: false }, response => {
      let body = "";
      response.setEncoding("utf8").on("data", chunk => { body += chunk; });
      response.on("error", reject);
      response.on("end", () => resolve({ status: response.statusCode, body: JSON.parse(body) }));
    }).on("error", reject).end();
  });
}

test("public table command watches a worktree, rebuilds dependent rows, and recovers after stop", {
  timeout: 75000, skip: canRun ? false : "Unix test requires the table-driven architecture extractor",
}, async () => {
  const temp = await mkdtemp("/tmp/nn-table-test-");
  const repo = join(temp, "code");
  const injected = join(temp, "extractor.py");
  const preload = join(temp, "barrier.mjs");
  const env = {
    ...process.env, NN_CODE_TABLE_HOME: join(temp, "data"), NN_CODE_TABLE_EXTRACTOR: injected,
    NN_CODE_HOME: temp, NN_CODE_LOG_DIR: join(temp, "logs"),
    TABLE_TEST_FIXTURE: temp, TABLE_TEST_EXTRACTOR: extractor,
    NODE_OPTIONS: [process.env.NODE_OPTIONS, "--import=" + pathToFileURL(preload)].filter(Boolean).join(" "),
  };
  async function table(operation, ...options) {
    const prefix = installed ? ["table"] : [entry];
    try {
      const { stdout } = await exec(installed ?? process.execPath, [...prefix, operation, "--repo", repo, ...options], { env });
      return JSON.parse(stdout);
    } catch (error) {
      error.message += "\n" + error.stdout;
      throw error;
    }
  }
  async function nextReady(lastVersion = 0) {
    return condition(async () => {
      const status = await table("status");
      assert.notEqual(status.status, "failed", JSON.stringify(status));
      return status.status === "ready" && status.version > lastVersion && status;
    }, "no newer ready version");
  }
  const query = (...options) => table("query", "--current", ...options);

  try {
    await writeFile(preload, [
      'import fs from "node:fs";',
      'import { syncBuiltinESMExports } from "node:module";',
      'import { join } from "node:path";',
      'const fixture = process.env.TABLE_TEST_FIXTURE;',
      'const at = name => join(fixture, name);',
      'if (process.argv[1]?.endsWith("/build-worker.mjs")) {',
      '  const send = process.send.bind(process);',
      '  process.send = (message, ...args) => {',
      '    if (message.type === "unchanged" && fs.existsSync(at("holdReceipt"))) {',
      '      fs.unlinkSync(at("holdReceipt"));',
      '      fs.writeFileSync(at("unchangedReady"), "");',
      '      const deadline = Date.now() + 8000;',
      '      const pause = new Int32Array(new SharedArrayBuffer(4));',
      '      while (!fs.existsSync(at("releaseReceipt")) && Date.now() < deadline) Atomics.wait(pause, 0, 0, 10);',
      '    }',
      '    return send(message, ...args);',
      '  };',
      '}',
      'if (process.argv[2] === "__serve") {',
      '  const timeout = globalThis.setTimeout;',
      '  globalThis.setTimeout = (callback, ms, ...args) => timeout(callback, ms === 350 ? 4000 : ms, ...args);',
      '  const kill = process.kill.bind(process);',
      '  let terminatedGroup;',
      '  process.kill = (pid, signal) => {',
      '    if (signal === 0 && pid === terminatedGroup && fs.existsSync(at("holdGroupProbe"))) {',
      '      fs.unlinkSync(at("holdGroupProbe"));',
      '      fs.writeFileSync(at("permissionProbeDelivered"), "");',
      '      throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });',
      '    }',
      '    const result = kill(pid, signal);',
      '    if (pid < 0 && signal === "SIGKILL") terminatedGroup = pid;',
      '    return result;',
      '  };',
      '  const watch = fs.watch;',
      '  fs.watch = (path, options, callback) => {',
      '    const watcher = watch(path, options, callback);',
      '    const delivery = setInterval(() => {',
      '      if (!fs.existsSync(at("deliverSourceEvent"))) return;',
      '      fs.unlinkSync(at("deliverSourceEvent"));',
      '      callback("change", "target.ts");',
      '    }, 10);',
      '    watcher.once("close", () => clearInterval(delivery));',
      '    return watcher;',
      '  };',
      '  syncBuiltinESMExports();',
      '}',
      "",
    ].join("\n"));
    await writeFile(injected, [
      "import os, signal, time",
      "from pathlib import Path",
      "original = Path(os.environ['TABLE_TEST_EXTRACTOR'])",
      "exec(compile(original.read_text(), str(original), 'exec'))",
      "extract = extract_from_file_detailed",
      "fixture = Path(os.environ['TABLE_TEST_FIXTURE'])",
      "def extract_from_file_detailed(root, file):",
      "    if file.name == 'target.ts' and (fixture / 'arm').exists():",
      "        (fixture / 'arm').unlink()",
      "        if (fixture / 'stubborn').exists(): signal.signal(signal.SIGTERM, signal.SIG_IGN)",
      "        (fixture / 'captured').write_text(str(os.getpid()))",
      "        for _ in range(1500):",
      "            if (fixture / 'release').exists(): break",
      "            time.sleep(0.01)",
      "    return extract(root, file)",
      "",
    ].join("\n"));
    await mkdir(repo);
    await exec("git", ["init", "-q", repo]);
    await writeFile(join(repo, "package.json"), '{"type":"module"}\n');
    await writeFile(join(repo, ".gitignore"), "ignored.ts\n");
    await writeFile(join(repo, "ignored.ts"), "export const ignored = 1;");
    await writeFile(join(repo, "main.ts"), 'import { item } from "./target.js";\nexport const result = item;\n');
    await writeFile(join(repo, "target.ts"), "export const item = 1;\n");
    await writeFile(join(repo, "unrelated.mjs"), "export const untouched = 1;\n");
    await writeFile(join(repo, "traced.ts"), "// @table:events object=Fixture module=fixture\nconst rules = [{ event: 'saved', producer: 'editor', consumer: 'index', targetOp: 'refresh', mode: 'sync' }];\n");
    await writeFile(join(repo, "dynamic.mjs"), "export const load = name => import(name);\n");

    await writeFile(join(temp, "arm"), "");
    const [a, b] = await Promise.all([table("ensure"), table("ensure")]);
    assert.equal(a.workspace, b.workspace);
    assert.equal(a.task, b.task);
    assert.equal(a.socket, b.socket);
    assert.equal((await stat(join(temp, "data", a.workspace))).mode & 0o777, 0o700);
    await condition(() => access(join(temp, "captured")).then(() => true, () => false), "initial capture did not start");
    const pending = await api(a.socket, "/v1/query?file=main.ts&kind=imports");
    assert.equal(pending.status, 409);
    assert.equal(pending.body.status, "building");
    assert.equal(pending.body.task, a.task);
    assert.equal(pending.body.version, null);
    assert.equal(Object.hasOwn(pending.body, "rows"), false);
    await writeFile(join(temp, "release"), "");
    const first = await nextReady();
    const initial = await query("--file", "main.ts", "--kind", "imports");
    assert.equal(initial.version, first.version);
    assert.deepEqual(initial.rows.map(row => row.to), ["target.ts"]);
    const socketStatus = (await api(a.socket, "/v1/status")).body;
    const steady = await Promise.all(Array.from({ length: 8 }, () => api(a.socket, "/v1/query?file=main.ts&kind=imports")));
    for (const result of steady) {
      assert.equal(result.status, 200);
      assert.equal(result.body.version, initial.version);
      assert.equal(result.body.observedInputVersion, socketStatus.observedInputVersion);
      assert.deepEqual(result.body.rows, initial.rows);
    }
    assert.equal((await api(a.socket, "/v1/status")).body.observedInputVersion, socketStatus.observedInputVersion);
    assert.equal((await query("--file", "ignored.ts")).rows.length, 0);
    assert.ok((await query("--file", "dynamic.mjs")).gaps.some(gap => gap.code === "DYNAMIC_MODULE_TARGET"));
    assert.ok((await query("--file", "traced.ts", "--kind", "events")).rows.some(row => row.evidence === "source_table"));

    const target = join(repo, "target.ts");
    const old = await stat(target);
    await writeFile(target, "export const next = 2;\n");
    await utimes(target, old.atime, old.mtime);
    const edited = await nextReady(first.version);
    assert.deepEqual(edited.changes.extracted, ["target.ts"]);
    assert.deepEqual(edited.changes.revalidated, ["main.ts", "target.ts"]);
    assert.equal((await query("--file", "target.ts", "--kind", "declares")).rows[0].to, "next");
    const unrelated = await query("--file", "unrelated.mjs", "--kind", "declares");
    assert.equal(unrelated.rows[0].to, "untouched");

    await rename(target, join(repo, "moved.ts"));
    const moved = await nextReady(edited.version);
    const missing = await query("--file", "main.ts", "--kind", "imports");
    assert.equal(missing.rows.length, 0);
    assert.ok(missing.gaps.some(gap => gap.code === "MODULE_TARGET_UNRESOLVED"));
    assert.equal((await query("--file", "target.ts")).rows.length, 0);

    await table("stop");
    await writeFile(target, "export const item = 3;\n");
    await table("ensure");
    const recovered = await nextReady(moved.version);
    assert.deepEqual(recovered.changes.extracted, ["target.ts"]);
    assert.equal((await query("--from", "main.ts", "--to", "target.ts", "--depth", "1")).rows[0].to, "target.ts");

    await unlink(join(temp, "captured"));
    await unlink(join(temp, "release"));
    await writeFile(join(temp, "arm"), "");
    await writeFile(target, "export const intermediate = 4;\n");
    await condition(() => access(join(temp, "captured")).then(() => true, () => false), "worker never captured the first edit");
    await writeFile(target, "export const final = 5;\n");
    const older = await table("query", "--file", "target.ts", "--kind", "declares");
    assert.equal(older.status, "updating");
    assert.equal(older.version, recovered.version);
    assert.equal(older.rows[0].to, "item");
    await assert.rejects(query("--file", "target.ts"), error => {
      assert.equal(error.code, 2);
      assert.equal(JSON.parse(error.stdout).code, "CURRENT_PENDING");
      return true;
    });
    await writeFile(join(temp, "release"), "");
    const final = await nextReady(recovered.version);
    assert.equal(final.version, recovered.version + 1);
    assert.equal((await query("--file", "target.ts", "--kind", "declares")).rows[0].to, "final");

    await unlink(join(temp, "captured"));
    await unlink(join(temp, "release"));
    await writeFile(join(temp, "holdReceipt"), "");
    const exactCurrent = api(a.socket, "/v1/query?file=target.ts&current=true");
    await condition(() => access(join(temp, "unchangedReady")).then(() => true, () => false),
      "the current query did not complete an unchanged observation");
    await writeFile(join(temp, "arm"), "");
    await writeFile(join(temp, "stubborn"), "");
    await writeFile(target, "export const stopped = 6;\n");
    await writeFile(join(temp, "deliverSourceEvent"), "");
    await condition(async () => (await api(a.socket, "/v1/status")).body.pendingPaths.includes("target.ts"),
      "the late source notification was not accepted");
    await writeFile(join(temp, "releaseReceipt"), "");
    const tooEarly = await exactCurrent;
    assert.equal(tooEarly.status, 409);
    assert.equal(tooEarly.body.code, "CURRENT_PENDING");
    assert.equal(tooEarly.body.version, final.version);
    assert.equal(tooEarly.body.status, "updating");
    assert.equal((await api(a.socket, "/v1/query?file=target.ts&kind=declares")).body.rows[0].to, "final");
    const pid = await condition(() => readFile(join(temp, "captured"), "utf8").catch(() => null), "stop fixture did not capture input");
    await writeFile(join(temp, "holdGroupProbe"), "");
    assert.equal((await table("stop")).status, "stopped");
    await access(join(temp, "permissionProbeDelivered"));
    await condition(() => {
      try {
        process.kill(Number(pid), 0);
        return false;
      } catch (error) {
        if (error.code === "ESRCH") return true;
        throw error;
      }
    }, "cancelled build left its extractor process alive", 5000);
  } finally {
    await writeFile(join(temp, "release"), "");
    await writeFile(join(temp, "releaseReceipt"), "");
    await table("stop").catch(() => {});
    await rm(temp, { recursive: true, force: true });
  }
});

test("real Git worktrees isolate indexes and failed publication retains the previous version", {
  timeout: 45000, skip: canRun ? false : "Unix test requires the table-driven architecture extractor",
}, async () => {
  const temp = await mkdtemp("/tmp/nn-table-test-");
  const repo = join(temp, "original");
  const linked = join(temp, "linked");
  const home = join(temp, "data");
  const env = { ...process.env, NN_CODE_TABLE_HOME: home, NN_CODE_HOME: temp, NN_CODE_LOG_DIR: join(temp, "logs") };
  async function table(path, op, ...options) {
    const prefix = installed ? ["table"] : [entry];
    const { stdout } = await exec(installed ?? process.execPath, [...prefix, op, "--repo", path, ...options], { env });
    return JSON.parse(stdout);
  }
  const wait = (path, version = 0, state = "ready") => condition(async () => {
    const status = await table(path, "status");
    if (state === "ready") assert.notEqual(status.status, "failed", JSON.stringify(status.error));
    return status.status === state && (state !== "ready" || status.version > version) && status;
  }, "expected repository state " + state);
  const at = (path, file, kind) => table(path, "query", "--file", file, "--kind", kind);
  try {
    await mkdir(repo);
    await exec("git", ["init", "-q", repo]);
    await mkdir(join(repo, "pkg"));
    await mkdir(join(repo, "common"));
    await mkdir(join(repo, "ignored"));
    await mkdir(join(repo, "probe/lib"), { recursive: true });
    await mkdir(join(repo, "probe/ordinary"));
    await mkdir(join(repo, "probe/oversized"));
    await mkdir(join(repo, "probe/invalid"));
    await writeFile(join(repo, ".gitignore"), "ignored/jsconfig.json\nprobe/lib/package.json\n");
    await writeFile(join(repo, "ignored/jsconfig.json"), '{"compilerOptions":{"module":"NodeNext","moduleResolution":"NodeNext"}}');
    await writeFile(join(repo, "ignored/main.mjs"), 'import { local } from "./target";\nexport { local };\n');
    await writeFile(join(repo, "ignored/target.mjs"), "export const local = true;\n");
    await writeFile(join(repo, "probe/import.mjs"), 'import { field } from "./lib";\nexport { field };\n');
    await writeFile(join(repo, "probe/control.mjs"), 'import { field } from "./ordinary";\nexport { field };\n');
    await writeFile(join(repo, "probe/size-limit.mjs"), 'import { field } from "./oversized";\nexport { field };\n');
    await writeFile(join(repo, "probe/bad-package.mjs"), 'import { field } from "./invalid";\nexport { field };\n');
    await writeFile(join(repo, "probe/lib/package.json"), '{"types":"other.d.ts"}');
    await writeFile(join(repo, "probe/lib/index.d.ts"), "export declare const field: number;\n");
    await writeFile(join(repo, "probe/lib/other.d.ts"), "export declare const field: string;\n");
    await writeFile(join(repo, "probe/ordinary/index.d.ts"), "export declare const field: number;\n");
    await writeFile(join(repo, "probe/oversized/package.json"), '{"types":"other.d.ts"}' + " ".repeat(16 * 1024 * 1024));
    await writeFile(join(repo, "probe/oversized/index.d.ts"), "export declare const field: number;\n");
    await writeFile(join(repo, "probe/oversized/other.d.ts"), "export declare const field: string;\n");
    await writeFile(join(repo, "probe/invalid/package.json"), '{"main":');
    await writeFile(join(repo, "probe/invalid/index.d.ts"), "export declare const field: number;\n");
    await writeFile(join(repo, "mapped.md"), "tracked anchor outside the language inventory\n");
    await writeFile(join(repo, "pkg/tsconfig.json"), '{"compilerOptions":{"moduleResolution":"Bundler","paths":{"@target":["./module.ts"]}},"include":["*.ts"]}');
    await writeFile(join(repo, "pkg/main.ts"), 'export { field } from "@target";\n');
    await writeFile(join(repo, "pkg/module.ts"), "export const field = 12;\n");
    await writeFile(join(repo, "common/package.json"), '{"type":"commonjs"}');
    await writeFile(join(repo, "common/main.js"), 'const ok = require("./target.js"); const fs = require("node:fs");\n');
    await writeFile(join(repo, "common/shadowed.js"), 'const wrapper = require => require("./target.js");\n');
    await writeFile(join(repo, "common/target.js"), "exports.item = 1;\n");
    await exec("git", ["-C", repo, "add", "--all"]);
    await exec("git", ["-C", repo, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "fixture"]);
    const head = (await exec("git", ["-C", repo, "rev-parse", "HEAD"])).stdout.trim();
    await mkdir(join(repo, ".tables"));
    await writeFile(join(repo, ".tables/map.md"), [
      "---", "mode: manual", "module: fixture", "verified_commit: " + head,
      "updated_at: 2026-12-09T00:00:00Z", "source_paths:", "  - mapped.md", "---", "",
      "## Relations", "| From | Relation | To |", "| --- | --- | --- |", "| Code | records | Anchor |", "",
    ].join("\n"));
    await exec("git", ["-C", repo, "worktree", "add", "-q", "--detach", linked]);
    await writeFile(join(linked, "pkg/module.ts"), "export const other = 9;\n");

    const registrations = await Promise.all([table(repo, "ensure"), table(linked, "ensure")]);
    assert.notEqual(registrations[0].workspace, registrations[1].workspace);
    const [original] = await Promise.all([wait(repo), wait(linked)]);
    assert.equal((await table(join(repo, "pkg"), "status")).workspace, registrations[0].workspace);
    assert.equal((await at(repo, "pkg/main.ts", "reexports")).rows[0].to, "pkg/module.ts");
    assert.equal((await at(repo, "pkg/module.ts", "declares")).rows[0].to, "field");
    assert.equal((await at(linked, "pkg/module.ts", "declares")).rows[0].to, "other");
    const common = await at(repo, "common/main.js", "imports");
    assert.deepEqual(common.rows.map(row => row.to), ["common/target.js"]);
    assert.equal(common.excluded[0].reason, "NODE_BUILTIN");
    assert.equal(common.result, "complete");
    assert.equal((await at(repo, "common/shadowed.js", "imports")).gaps[0].code, "COMMONJS_BINDING_UNVERIFIED");
    assert.equal((await at(repo, ".tables/map.md", "relations")).rows[0].freshness, "fresh");
    const ignored = await at(repo, "ignored/main.mjs", "imports");
    assert.equal(ignored.rows.length, 0);
    assert.equal(ignored.gaps[0].code, "PROJECT_CONFIG_UNVERIFIED");
    assert.equal(ignored.gaps[0].config, "ignored/jsconfig.json");
    const targetConfig = await at(repo, "probe/import.mjs", "imports");
    assert.equal(targetConfig.rows.length, 0);
    assert.deepEqual(targetConfig.gaps[0].configs, ["probe/lib/package.json"]);
    assert.equal(targetConfig.gaps[0].code, "MODULE_CONFIG_OUTSIDE_INDEX");
    assert.equal((await at(repo, "probe/control.mjs", "imports")).rows[0].to, "probe/ordinary/index.d.ts");
    for (const [file, config] of [["size-limit", "oversized"], ["bad-package", "invalid"]]) {
      const unreadTargetConfig = await at(repo, "probe/" + file + ".mjs", "imports");
      assert.equal(unreadTargetConfig.rows.length, 0);
      assert.deepEqual(unreadTargetConfig.gaps[0].configs, ["probe/" + config + "/package.json"]);
    }

    await writeFile(join(repo, "mapped.md"), "changed anchor\n");
    const mapped = await wait(repo, original.version);
    assert.deepEqual(mapped.changes.extracted, []);
    assert.equal((await at(repo, ".tables/map.md", "relations")).rows[0].freshness, "stale");

    const published = join(home, registrations[0].workspace, "index.json");
    const backup = join(temp, "last-published.json");
    await rename(published, backup);
    await mkdir(published);
    try {
      await writeFile(join(repo, "pkg/module.ts"), "export const changed = 13;\n");
      const failed = await wait(repo, mapped.version, "failed");
      assert.equal(failed.error.code, "INDEX_PUBLISH_FAILED");
      const old = await at(repo, "pkg/module.ts", "declares");
      assert.equal(old.version, mapped.version);
      assert.equal(old.rows[0].to, "field");
      await assert.rejects(table(repo, "forget"), error => {
        const reply = JSON.parse(error.stdout);
        assert.equal(reply.code, "INDEX_FORGET_FAILED");
        assert.equal(reply.status, "stopped");
        return true;
      });
      await assert.rejects(table(repo, "status"), error => JSON.parse(error.stdout).status === "offline");
    } finally {
      await rm(published, { recursive: true });
      await rename(backup, published);
    }
    const currentRegistration = await table(repo, "ensure");
    const recovered = await wait(repo, mapped.version);
    assert.deepEqual(recovered.changes.extracted, ["pkg/module.ts"]);
    assert.equal((await at(repo, "pkg/module.ts", "declares")).rows[0].to, "changed");
    const socket = currentRegistration.socket;
    const incomplete = createConnection(socket);
    const unread = createConnection(socket);
    let reopened;
    try {
      await Promise.all([once(incomplete, "connect"), once(unread, "connect")]);
      incomplete.resume();
      incomplete.write("GET /v1/status HTTP/1.1\r\nHost:");
      unread.pause();
      unread.write("POST /v1/stop HTTP/1.1\r\nHost: localhost\r\nContent-Length: 0\r\n\r\n");
      await condition(async () => {
        try {
          await api(socket, "/v1/status");
          return false;
        } catch (error) {
          if (error.code === "ECONNREFUSED" || error.code === "ENOENT") return true;
          if (error.code === "ECONNRESET") return false;
          throw error;
        }
      }, "unread stop response kept the listener running", 7500);
      await condition(() => incomplete.destroyed, "service did not close the unfinished HTTP connection", 5500);
      await table(repo, "ensure");
      reopened = await condition(async () => {
        const state = await table(repo, "status");
        return state.status === "ready" && state;
      }, "closed listener did not release the workspace lock");
    } finally {
      incomplete.destroy();
      unread.destroy();
    }
    assert.equal(reopened.version, recovered.version);
    await table(repo, "forget");
    await assert.rejects(access(published), { code: "ENOENT" });
  } finally {
    await Promise.all([repo, linked].map(path => table(path, "stop").catch(() => {})));
    await rm(temp, { recursive: true, force: true });
  }
});

test("an explicit local Node ESM target resolves outside a TS-only compiler project", {
  timeout: 25000, skip: canRun ? false : "Unix test requires the table-driven architecture extractor",
}, async () => {
  const repo = await mkdtemp("/tmp/nn-table-esm-");
  const home = await mkdtemp("/tmp/nn-table-esm-state-");
  const env = { ...process.env, NN_CODE_TABLE_HOME: home, NN_CODE_HOME: home, NN_CODE_LOG_DIR: join(home, "logs") };
  async function table(operation, ...options) {
    const prefix = installed ? ["table"] : [entry];
    const { stdout } = await exec(installed ?? process.execPath, [...prefix, operation, "--repo", repo, ...options], { env });
    return JSON.parse(stdout);
  }
  try {
    await exec("git", ["init", "-q", repo]);
    await writeFile(join(repo, "tsconfig.json"), '{"compilerOptions":{"module":"NodeNext","moduleResolution":"NodeNext"},"include":["types.ts"]}');
    await writeFile(join(repo, "types.ts"), "export interface Shape {};\n");
    await writeFile(join(repo, "actual.mjs"), "export const actual = 1;\n");
    await writeFile(join(repo, "type-only.mts"), "export const typeOnly = 2;\n");
    await writeFile(join(repo, "good.mjs"), 'import { actual } from "./actual.mjs";\nif (actual !== 1) process.exit(9);\n');
    await writeFile(join(repo, "unknown.mjs"), 'import "./actual";\nimport "./type-only.mjs";\n');
    await exec(process.execPath, [join(repo, "good.mjs")]);
    await assert.rejects(exec(process.execPath, [join(repo, "unknown.mjs")]), /ERR_MODULE_NOT_FOUND/);
    await table("ensure");
    await condition(async () => {
      const result = await table("status");
      assert.notEqual(result.status, "failed", JSON.stringify(result.error));
      return result.status === "ready";
    }, "Node ESM fixture did not publish");

    const good = await table("query", "--file", "good.mjs", "--kind", "imports");
    assert.deepEqual(good.rows.map(row => [row.to, row.evidence, row.resolution]), [
      ["actual.mjs", "compiler", "node_esm_exact"],
    ]);
    const unknown = await table("query", "--file", "unknown.mjs", "--kind", "imports");
    assert.equal(unknown.result, "incomplete");
    assert.deepEqual(unknown.rows, []);
    assert.deepEqual(unknown.gaps.map(gap => gap.specifier), ["./actual", "./type-only.mjs"]);
  } finally {
    await table("forget").catch(() => table("stop").catch(() => {}));
    await Promise.all([repo, home].map(path => rm(path, { recursive: true, force: true })));
  }
});
