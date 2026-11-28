import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openAppInferClient } from "../application/sdk/app-runtime.mjs";
import { runXingchiSigninBatch } from "../application/xingchi-app/signin-app.mjs";
import { runXingchiRegister } from "../application/xingchi-app/register-app.mjs";

const RELEASE_BIN_DIR = "/Volumes/extension/playground/nnanything-runs/browser-training-20261127/release-models-bin";

test("application/sdk openAppInferClient connects to Rust nn-infer REST and decides", async () => {
  const client = await openAppInferClient(RELEASE_BIN_DIR);
  try {
    const health = await client.health();
    assert.equal(health.status, "ok");
    const dec = await client.decide("l2-count-sat-r2", {
      state: {
        collectedRatio: 1,
        countMeetsOrExceedsTarget: true,
        validResultScoreMean: 0.9,
        bottomSemanticSignal: 0.8,
        nextControlSignal: 0.9,
        noNewUniqueItems: false,
        obstacleDetected: false,
      },
    });
    assert.equal(dec.state, "satisfied");
  } finally {
    client.close();
  }
});

test("xingchi-app handles multi-profile signin, challenge pause, and secret-free register JSON", async () => {
  const outDir = await mkdtemp(join(tmpdir(), "xingchi-app-test-"));
  try {
    const accounts = [
      { email: "a@agent-pi.com", profileId: "p-a" },
      { email: "b@agent-pi.com", profileId: "p-b" },
      { email: "c@agent-pi.com", profileId: "p-c" },
    ];

    const summary = await runXingchiSigninBatch(
      accounts,
      async ({ email }) => {
        let claimed = email === "b@agent-pi.com";
        let modalOpen = email === "a@agent-pi.com";
        return {
          async goto() {},
          async observeDashboard() {
            if (email === "c@agent-pi.com") {
              return { hasChallengeOrLogin: true, reason: "captcha_required" };
            }
            return {
              hasChallengeOrLogin: false,
              hasAnnouncementModal: modalOpen,
              closeModalRef: modalOpen ? "close-1" : null,
              claimedToday: claimed,
              checkinControlRef: claimed ? null : "checkin-1",
              evidenceText: claimed ? "Claimed today" : "Check in for 300",
            };
          },
          async clickControl(ref) {
            if (ref === "close-1") modalOpen = false;
            if (ref === "checkin-1") claimed = true;
          },
          async closeAndRelease() {
            return true;
          },
        };
      },
      { date: "2026-11-28", outputDir: outDir },
    );

    assert.equal(summary.totalAccounts, 3);
    assert.equal(summary.claimed, 1);
    assert.equal(summary.alreadyClaimed, 1);
    assert.equal(summary.needsHuman, 1);
    assert.equal(summary.errors, 0);

    const saved = JSON.parse(await readFile(summary.outputJsonPath, "utf8"));
    assert.equal(saved.results[0].closedSpace, true);
    assert.equal(saved.results[2].status, "needs_human");

    // Register: active challenge -> needs_human without bypass; clear -> registered without password leak
    const regBlocked = await runXingchiRegister(
      { email: "new@agent-pi.com", profileId: "p-new", password: "super-secret-password" },
      {
        goto: async () => {},
        observeRegisterPage: async () => ({ hasActiveChallenge: true, onDashboard: false }),
        submitRegistrationForm: async () => { throw new Error("must not submit during challenge"); },
        closeAndRelease: async () => false,
      },
    );
    assert.equal(regBlocked.status, "needs_human");
    assert.equal(JSON.stringify(regBlocked).includes("super-secret-password"), false);

    const regOk = await runXingchiRegister(
      { email: "new@agent-pi.com", profileId: "p-new", password: "super-secret-password" },
      {
        goto: async () => {},
        observeRegisterPage: async () => ({ hasActiveChallenge: false, onDashboard: true }),
        submitRegistrationForm: async () => {},
        closeAndRelease: async () => true,
      },
      { outputJsonPath: join(outDir, "reg.json") },
    );
    assert.equal(regOk.status, "registered");
    assert.equal(regOk.closedSpace, true);
    const regRaw = await readFile(regOk.outputJsonPath, "utf8");
    assert.equal(regRaw.includes("super-secret-password"), false);
  } finally {
    await rm(outDir, { recursive: true, force: true });
  }
});
