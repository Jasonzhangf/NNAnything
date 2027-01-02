import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, rmSync, symlinkSync } from "node:fs";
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
    assert.deepEqual(
      readdirSync(dir).sort(),
      ["nn-computer", "nn-computer.operations.json"],
      "build must atomically publish only nn-computer and nn-computer.operations.json",
    );

    const signed = assertNonAdhocSigned(bin);
    assert.equal(signed.ok, true);
    if (!signed.skipped) {
      assert.equal(signed.teamIdentifier, "7UH9F8D28A", "nn-computer must be signed with TeamIdentifier 7UH9F8D28A");
      assert.ok(signed.authorities.length > 0, "nn-computer missing Authority chain");
    }

    const callRaw = (args, input, code) => {
      const r = exec(bin, args, input);
      assert.equal(r.status, code, `${JSON.stringify(args)} ${r.stderr} ${r.stdout}`);
      return JSON.parse(r.stdout);
    };
    const call = (op, params = {}, code = 0) => callRaw([], JSON.stringify({ op, ...params }), code);

    // U1: --help / -h exit 0 with concise JSON usage
    for (const flag of ["--help", "-h"]) {
      const help = callRaw([flag], "", 0);
      assert.equal(help.ok, true);
      assert.ok(Array.isArray(help.flags) && help.flags.includes("--help"));
      assert.ok(Array.isArray(help.ops) && help.ops.includes("window.list"));
    }
    assert.deepEqual(callRaw(["--bogus"], "", 4), { ok: false, error: "UNKNOWN_ARGUMENT" });

    // U1: empty stdin, invalid JSON, missing required fields -> INVALID_JSON_INPUT exit 4
    for (const bad of ["", "   \n", "{bad", "[]", "{}", JSON.stringify({ bundleId: "x" }), JSON.stringify({ op: 123 })]) {
      assert.deepEqual(callRaw([], bad, 4), { ok: false, error: "INVALID_JSON_INPUT" }, `bad input: ${JSON.stringify(bad)}`);
    }

    // U1: missing / malformed operations table fails closed at startup
    const savedTable = readFileSync(defaultTablePath);
    rmSync(table);
    assert.deepEqual(callRaw(["--help"], "", 0).ok, true, "--help must work without table file");
    assert.deepEqual(call("app.list", {}, 4), { ok: false, error: "TABLE_FILE_MISSING" });
    writeFileSync(table, "{not-json");
    assert.deepEqual(call("app.list", {}, 4), { ok: false, error: "TABLE_FILE_INVALID" });
    writeFileSync(table, savedTable);

    const rules = JSON.parse(readFileSync(table, "utf8"));
    const listRule = rules.find(r => r.when.op === "app.list");
    assert.ok(listRule, "expected app.list rule in operations table");
    const redirected = rules.map(r =>
      r.when.op === "app.list" ? { ...r, plan: { ...r.plan, action: "displays" } } : r,
    );
    writeFileSync(table, JSON.stringify(redirected));
    assert.ok(call("app.list").displays.length > 0);

    writeFileSync(table, savedTable);
    assert.ok(Array.isArray(call("app.list").apps));
    assert.ok(call("display.list").displays.length > 0);

    // U1: duplicate rule keys fail closed at startup even for a non-matching op
    writeFileSync(table, JSON.stringify([...rules, listRule]));
    assert.match(call("app.list", {}, 4).error, /TABLE_RULE_AMBIGUOUS/);
    assert.match(call("display.list", {}, 4).error, /TABLE_RULE_AMBIGUOUS/);

    writeFileSync(table, savedTable);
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
