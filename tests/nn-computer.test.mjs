import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertNonAdhocSigned } from "../scripts/lib/macos-codesign.mjs";

test(
  "macOS desktop command uses one table, is non-ad-hoc signed, and fails closed without permission-prompting app fixtures",
  { skip: process.platform !== "darwin" },
  t => {
    const dir = mkdtempSync(join(tmpdir(), "nn-computer-"));
    const bin = join(dir, "nn-computer");
    const table = join(dir, "nn-computer.operations.json");
    const defaultTablePath = "lib/adapters/computer-use/operations.json";
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    function exec(cmd, args, input) {
      const r = spawnSync(cmd, args, { encoding: "utf8", input, timeout: 60000 });
      assert.ifError(r.error);
      return r;
    }

    const build = exec("sh", ["scripts/build-computer.sh", dir]);
    assert.equal(build.status, 0, build.stderr);

    const signed = assertNonAdhocSigned(bin);
    assert.equal(signed.ok, true);
    if (!signed.skipped) {
      assert.ok(signed.teamIdentifier, "nn-computer missing TeamIdentifier");
      assert.ok(signed.authorities.length > 0, "nn-computer missing Authority chain");
    }

    const call = (op, params = {}, code = 0) => {
      const r = exec(bin, [], JSON.stringify({ op, ...params }));
      assert.equal(r.status, code, `${op} ${r.stderr} ${r.stdout}`);
      return JSON.parse(r.stdout);
    };

    const rules = JSON.parse(readFileSync(table, "utf8"));
    const listRule = rules.find(r => r.when.op === "app.list");
    assert.ok(listRule, "expected app.list rule in operations table");
    const redirected = rules.map(r =>
      r.when.op === "app.list" ? { ...r, plan: { ...r.plan, action: "displays" } } : r,
    );
    writeFileSync(table, JSON.stringify(redirected));
    assert.ok(call("app.list").displays.length > 0);

    writeFileSync(table, readFileSync(defaultTablePath));
    assert.ok(Array.isArray(call("app.list").apps));
    assert.ok(call("display.list").displays.length > 0);

    writeFileSync(table, JSON.stringify([...rules, listRule]));
    assert.match(call("app.list", {}, 4).error, /TABLE_RULE_AMBIGUOUS/);

    writeFileSync(table, readFileSync(defaultTablePath));
    assert.equal(call("app.nonsense", {}, 4).error, "TABLE_NO_MATCH");
    assert.equal(call("app.list", { bogus: 1 }, 4).error, "UNKNOWN_FIELD");
    assert.equal(
      call("app.select", { bundleId: "org.nnanything.nonexistent.test" }, 2).error,
      "NOT_FOUND",
    );

    const absent = join(dir, "missing.app");
    const alias = join(dir, "alias.app");
    symlinkSync(absent, alias);
    for (const path of [absent, alias]) {
      assert.equal(call("app.open", { path }, 4).error, "LOCAL_VOLUME_UNCONFIRMED");
    }

    assert.equal(
      call(
        "app.activate",
        { app: { pid: 999999, bundleId: "org.nnanything.nonexistent.test", started: 0 } },
        2,
      ).error,
      "STALE_APP",
    );
  },
);
