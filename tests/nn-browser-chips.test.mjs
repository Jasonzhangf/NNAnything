import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { createServer } from "node:http";
import { assertNonAdhocSigned, signMachoBinary } from "../scripts/lib/macos-codesign.mjs";

test("browser observation wiring follows its table and rejects overlap before writing", async t => {
  const dir = mkdtempSync(join(tmpdir(), "nn-chip-policy-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const src = join(dir, "scripts", "native");
  cpSync(resolve("scripts/native"), src, { recursive: true, filter: p => !p.endsWith("/target") });
  cpSync(resolve("lib/adapters/computer-use"), join(dir, "lib", "adapters", "computer-use"), { recursive: true });
  for (const file of ["driver.mjs", "search-routes.mjs", "kinematics.mjs"]) {
    const asset = join("application/browser-runner", file);
    cpSync(resolve(asset), join(dir, asset));
  }
  const table = join(src, "browser_tables.rs");
  const source = readFileSync(table, "utf8");
  const row = '(false,None,"use")';
  assert.equal(source.split(row).length, 2);
  const page = join(dir, "items.html");
  const spec = {vw:720, vh:400, nodes:[
    {id:"a", tag:"article", surfaceKind:"item", itemKey:"1", label:"Item", x:20, y:40, w:200, h:40}
  ]};
  writeFileSync(page, '<script id="nn-viewport-spec" type="application/json">' + JSON.stringify(spec) + '</script>');
  const server = createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/html;charset=utf-8" });
    res.end(readFileSync(page));
  });
  await new Promise((done, reject) => server.once("error", reject).listen(0, "127.0.0.1", done));
  t.after(() => new Promise(done => server.close(done)));
  const goal = {profileId:"iso-chip",url:`http://127.0.0.1:${server.address().port}/items.html`,
    conditions:[{id:"items",kind:"extract_items",targetCount:1}]};
  const model = join(dir, "model.nnbin");
  cpSync(resolve("dist/models/nn-browser-policy.nnbin"), model);
  const original = readFileSync(model);
  const exe = process.platform === "win32" ? "nn-browser.exe" : "nn-browser";
  function run(bin, db) {
    return new Promise((done, reject) => execFile(bin, ["run", "--goal", JSON.stringify(goal), "--model-path", model,
      "--driver-path",resolve("application/browser-runner/driver.mjs"), "--db-path", db],
      { encoding:"utf8", timeout:15000, env:{...process.env, NN_BROWSER_BACKEND:"http-viewport"} },
      (error, stdout, stderr) => {
        if (error && !Number.isInteger(error.code)) return reject(error);
        done({status: error ? error.code : 0, stdout, stderr});
      }));
  }
  function variant(replacement) {
    writeFileSync(table, source.replace(row, replacement));
    const build = spawnSync("cargo", ["build","--locked","--bin","nn-browser","--target-dir",join(dir,"target")],
      {cwd:src,encoding:"utf8",timeout:120000});
    assert.ifError(build.error);
    assert.equal(build.status,0,build.stderr);
    const bin = join(dir,"target","debug",exe);
    const signature = signMachoBinary(bin, "org.nnanything.test.browser-chips");
    console.log(JSON.stringify({case:"signed_variant", replacement, signature}));
    return bin;
  }
  assertNonAdhocSigned(resolve("dist/bin",exe));
  const base = await run(resolve("dist/bin",exe),join(dir,"base.db"));
  assert.equal(base.status,0,base.stderr + base.stdout);
  assert.equal(JSON.parse(base.stdout).extractedItemsCount,1);
  const changed = await run(variant('(false,None,"unknown")'),join(dir,"changed.db"));
  assert.equal(changed.status,3,changed.stderr + changed.stdout);
  assert.equal(JSON.parse(changed.stdout).observationFailure.errorCode,"EMPTY_VIEWPORT");
  const db = join(dir,"conflict.db");
  const denied = await run(variant(row + ',(false,None,"unknown")'),db);
  assert.equal(denied.status,2,denied.stderr + denied.stdout);
  assert.match(denied.stderr,/TABLE_RULE_AMBIGUOUS/);
  assert.equal(existsSync(db),false);
  assert.deepEqual(readFileSync(model),original);
});
