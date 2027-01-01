import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  assertNonAdhocSigned,
  isUnsignedCiAllowed,
  resolveSigningIdentity,
  selectAppleSigningIdentity,
  signMachoBinary,
  validateExplicitIdentity,
} from "../scripts/lib/macos-codesign.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "..");

test("selectAppleSigningIdentity skips non-Apple, CSSMERR, and REVOKED identities and obeys priority", () => {
  const sample = [
    '  1) 68A9727C718D0F91D0F1AB3BF580A9C98333CF21 "ZTerm Local Code Signing"',
    '  2) 1111111111111111111111111111111111111111 "Developer ID Application: Bad (CSSMERR_TP_CERT_EXPIRED)"',
    '  3) 2222222222222222222222222222222222222222 "Developer ID Application: Revoked REVOKED"',
    '  4) 3333333333333333333333333333333333333333 "Apple Distribution: Dist (AAA111)"',
    '  5) 4444444444444444444444444444444444444444 "Mac Developer: Mac (BBB222)"',
    '  6) 5555555555555555555555555555555555555555 "Apple Development: Dev (CCC333)"',
  ].join("\n");
  assert.deepEqual(selectAppleSigningIdentity(sample), {
    sha1: "5555555555555555555555555555555555555555",
    label: "Apple Development: Dev (CCC333)",
    priority: 2,
  });

  const withDevId = `${sample}\n  7) 6666666666666666666666666666666666666666 "Developer ID Application: Prod (DDD444)"`;
  assert.deepEqual(selectAppleSigningIdentity(withDevId), {
    sha1: "6666666666666666666666666666666666666666",
    label: "Developer ID Application: Prod (DDD444)",
    priority: 1,
  });

  const onlySelfSigned = '  1) 68A9727C718D0F91D0F1AB3BF580A9C98333CF21 "ZTerm Local Code Signing"';
  assert.equal(selectAppleSigningIdentity(onlySelfSigned), null);
});

test("explicit ad-hoc identities are rejected even under GitHub Actions CI env", () => {
  for (const token of ["-", "adhoc", "ad-hoc", "AD-HOC", " - "]) {
    assert.throws(() => validateExplicitIdentity(token), /FORBIDDEN_ADHOC_SIGNING_IDENTITY/);
    const env = { ...process.env, NN_MAC_SIGN_IDENTITY: token, GITHUB_ACTIONS: "true", CI: "true" };
    assert.throws(() => resolveSigningIdentity(env), /FORBIDDEN_ADHOC_SIGNING_IDENTITY/);
    if (process.platform === "darwin") {
      assert.throws(() => signMachoBinary("/nonexistent", "org.nnanything.test", env), /FORBIDDEN_ADHOC_SIGNING_IDENTITY/);
      assert.throws(() => assertNonAdhocSigned("/nonexistent", env), /FORBIDDEN_ADHOC_SIGNING_IDENTITY/);
    }
  }
});

test("isUnsignedCiAllowed never allows skipping locally without GITHUB_ACTIONS=true and CI=true", () => {
  assert.equal(isUnsignedCiAllowed({}), false);
  assert.equal(isUnsignedCiAllowed({ CI: "true" }), false);
  assert.equal(isUnsignedCiAllowed({ GITHUB_ACTIONS: "true" }), false);
});

test("linker-adhoc Mach-O is rejected by assertNonAdhocSigned and accepted after signMachoBinary", t => {
  if (process.platform !== "darwin") {
    t.skip("macOS-only codesign behavior");
    return;
  }
  const identity = resolveSigningIdentity(process.env);
  if (!identity) {
    t.skip("no Apple signing identity installed on this host");
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "nn-codesign-gate-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const src = join(dir, "probe.c");
  const bin = join(dir, "probe");
  writeFileSync(src, "int main(void) { return 0; }\n", "utf8");
  execFileSync("/usr/bin/cc", [src, "-o", bin], { stdio: "pipe" });

  // arm64 macOS linker produces linker-signed ad-hoc Mach-O by default.
  assert.throws(() => assertNonAdhocSigned(bin), /FORBIDDEN_ADHOC_SIGNATURE|MISSING_CODESIGN_AUTHORITY|MISSING_TEAM_IDENTIFIER/);

  const signed = signMachoBinary(bin, "org.nnanything.test.probe");
  assert.equal(signed.ok, true);
  assert.equal(signed.skipped, false);
  assert.ok(signed.teamIdentifier);
  assert.ok(signed.authorities.length > 0);

  const verified = assertNonAdhocSigned(bin);
  assert.equal(verified.ok, true);
  assert.equal(verified.teamIdentifier, signed.teamIdentifier);
});

test("built dist/bin native binaries are non-ad-hoc signed on macOS hosts with Apple certs", t => {
  if (process.platform !== "darwin") {
    t.skip("macOS-only codesign verification");
    return;
  }
  if (!resolveSigningIdentity(process.env)) {
    t.skip("no Apple signing identity installed on this host");
    return;
  }
  for (const name of ["nn-code", "nn-infer", "nn-browser", "nn-gui"]) {
    const binPath = join(REPO_ROOT, "dist", "bin", name);
    assert.ok(existsSync(binPath), `expected built binary at ${binPath}`);
    const verified = assertNonAdhocSigned(binPath);
    assert.equal(verified.ok, true);
    assert.equal(verified.skipped, false);
    assert.ok(verified.teamIdentifier, `${name} missing TeamIdentifier`);
    assert.ok(verified.authorities.length > 0, `${name} missing Authority chain`);
  }
});

test("AGENTS.md records the non-ad-hoc signing prohibition, canonical helper, and permission-app ban", () => {
  const agentsMd = readFileSync(join(REPO_ROOT, "AGENTS.md"), "utf8");
  assert.match(agentsMd, /macOS 代码签名硬禁令/);
  assert.match(agentsMd, /scripts\/lib\/macos-codesign\.mjs/);
  assert.match(agentsMd, /Signature=adhoc/);
  assert.match(agentsMd, /Practice\.app/);
  assert.match(agentsMd, /TCC|系统权限/);
});

test("removed Practice.app fixture does not exist and is absent from tests/ and scripts/", () => {
  assert.equal(
    existsSync(join(REPO_ROOT, "tests", "fixtures", "desktop.swift")),
    false,
    "tests/fixtures/desktop.swift must remain removed",
  );
  const selfPath = join(REPO_ROOT, "tests", "macos-codesign-gate.test.mjs");
  const hits = [];
  function walk(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === "target") continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && full !== selfPath) {
        const text = readFileSync(full, "utf8");
        if (/Practice\.app|org\.nnanything\.practice/i.test(text)) {
          hits.push(full);
        }
      }
    }
  }
  walk(join(REPO_ROOT, "tests"));
  walk(join(REPO_ROOT, "scripts"));
  assert.deepEqual(hits, [], `unexpected Practice.app references: ${hits.join(", ")}`);
});
