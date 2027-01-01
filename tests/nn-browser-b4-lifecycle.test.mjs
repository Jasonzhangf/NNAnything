import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..");
const NN_BROWSER_BIN = resolve(
  REPO_ROOT,
  "dist/bin",
  process.platform === "win32" ? "nn-browser.exe" : "nn-browser",
);
const BOOTSTRAP_MODEL = resolve(REPO_ROOT, "dist/models/nn-browser-policy.nnbin");
const DRIVER_PATH = resolve(REPO_ROOT, "application/browser-runner/driver.mjs");
const LOOPBACK_ORIGIN = ["http", "://", "localhost"].join("");

function makeSandbox(prefix) {
  const dir = mkdtempSync(join(tmpdir(), `nn-browser-b4-${prefix}-`));
  const dbPath = join(dir, "state.sqlite3");
  const modelPath = join(dir, "policy.nnbin");
  const preloadPath = join(dir, "fetch-fixture-preload.cjs");
  copyFileSync(BOOTSTRAP_MODEL, modelPath);
  writeFileSync(
    preloadPath,
    `const fs = require("node:fs");
const path = require("node:path");
const origFetch = globalThis.fetch;
const prefix = ${JSON.stringify(LOOPBACK_ORIGIN)} + "/";
globalThis.fetch = async (input, init) => {
  const raw = typeof input === "string" ? input : String(input?.url || input);
  if (raw.startsWith(prefix)) {
    const u = new URL(raw);
    const file = path.join(${JSON.stringify(dir)}, path.basename(u.pathname));
    if (!fs.existsSync(file)) return new Response("not found", { status: 404 });
    return new Response(fs.readFileSync(file, "utf8"), {
      status: 200,
      headers: { "content-type": "text/html;charset=utf-8" },
    });
  }
  return origFetch(input, init);
};
`,
    "utf8",
  );
  return {
    dir,
    dbPath,
    modelPath,
    preloadPath,
    nodeOptions: `--require=${JSON.stringify(preloadPath)}`,
    cleanup() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function writeViewportFixture(dir, name, specObj) {
  const filePath = join(dir, `${name}.html`);
  const html = `<!doctype html><html><body><script id="nn-viewport-spec" type="application/json">${JSON.stringify(specObj)}</script></body></html>`;
  writeFileSync(filePath, html, "utf8");
  return `${LOOPBACK_ORIGIN}/${name}.html`;
}

function runNnBrowser(sb, args, extraEnv = {}) {
  return spawnSync(NN_BROWSER_BIN, args, {
    cwd: REPO_ROOT,
    encoding: "utf8",
    env: {
      ...process.env,
      NN_BROWSER_BACKEND: "http-viewport",
      NN_BROWSER_DRIVER_PATH: DRIVER_PATH,
      NN_BROWSER_MODEL_PATH: sb.modelPath,
      NODE_OPTIONS: sb.nodeOptions,
      ...extraEnv,
    },
  });
}

function runGoal(sb, goalObj, extraEnv = {}) {
  return runNnBrowser(
    sb,
    ["run", "--goal", JSON.stringify(goalObj), "--db-path", sb.dbPath],
    extraEnv,
  );
}

test("B4.1 Scenarios #4 & #7: idempotent login/check-in 0-click short-circuit, sustained check-in + modal dismiss, and OptimisticRollbackGuard fail-closed red line", () => {
  const sb = makeSandbox("idempotent-and-optimistic");
  try {
    const actionLogPath = join(sb.dir, "b4-1-actions.jsonl");

    // 1. Idempotent login short-circuit: page already authenticated -> 0 physical clicks/types
    const loggedInUrl = writeViewportFixture(sb.dir, "already-logged-in", {
      vw: 1280,
      vh: 800,
      actionLogPath,
      visibleTexts: ["Welcome back, @jason"],
      nodes: [
        { id: "nav-dash", tag: "div", surfaceKind: "content", label: "Welcome back, @jason", x: 60, y: 40, w: 320, h: 40 },
        { id: "btn-logout", tag: "button", surfaceKind: "control", label: "Sign Out", x: 960, y: 40, w: 140, h: 40 },
      ],
    });
    const idemLogin = runGoal(
      sb,
      {
        profileId: "scoped-portal-user",
        sourceFamily: "browser:b4_idempotent_login",
        url: loggedInUrl,
        idempotentAnchor: "Welcome back",
        conditions: [
          { id: "u", kind: "fill_slot", slotName: "username", slotRole: "principal", expectedValue: "jason" },
          { id: "p", kind: "fill_slot", slotName: "password", slotRole: "secret_vault_ref", expectedValue: "vault://portal/pwd" },
          { id: "go", kind: "click_target", slotRole: "commit_trigger", expectedValue: "Sign In" },
        ],
      },
      { NN_BROWSER_VAULT_JSON: JSON.stringify({ "vault://portal/pwd": "S3cr3t!2027" }) },
    );
    assert.equal(idemLogin.status, 0, idemLogin.stderr || idemLogin.stdout);
    const idemBody = JSON.parse(idemLogin.stdout.trim());
    assert.equal(idemBody.status, "Achieved");
    assert.equal(idemBody.stepCount, 1, "idempotent login must finish in 1 terminal step with 0 physical actions");
    assert.equal(existsSync(actionLogPath), false, "zero clicks may be dispatched when idempotentAnchor is present");
    assert.ok(
      idemBody.goalLedger.every((c) => c.status === "satisfied" && c.evidence.startsWith("idempotent_anchor_present:")),
    );

    // 2. Sustained daily check-in + reward modal dismiss -> Achieved
    const checkinOkUrl = writeViewportFixture(sb.dir, "checkin-sustained-ok", {
      vw: 1280,
      vh: 800,
      nodes: [
        {
          id: "btn-checkin",
          tag: "button",
          surfaceKind: "control",
          label: "Daily Check-in",
          x: 120,
          y: 120,
          w: 200,
          h: 48,
          onClickEffect: {
            updateNodes: [{ id: "btn-checkin", label: "Checked in today", enabled: false }],
            addTexts: ["Streak +10 pts"],
            addNodes: [
              {
                id: "reward-dialog",
                tag: "dialog",
                role: "dialog",
                isModalBackdrop: true,
                inModal: true,
                fixed: true,
                label: "Reward +10 pts",
                x: 360,
                y: 180,
                w: 520,
                h: 320,
                z: 50,
              },
              {
                id: "reward-close",
                tag: "button",
                surfaceKind: "dismiss",
                inModal: true,
                fixed: true,
                label: "×",
                x: 820,
                y: 196,
                w: 44,
                h: 40,
                z: 60,
                onClickEffect: { closeModal: true },
              },
            ],
          },
        },
      ],
    });
    const checkinOk = runGoal(sb, {
      profileId: "scoped-checkin-user",
      sourceFamily: "browser:b4_checkin_sustained",
      url: checkinOkUrl,
      conditions: [
        {
          id: "claim",
          kind: "click_target",
          expectedValue: "Daily Check-in",
          alreadySatisfiedText: "Checked in today",
          sustained: true,
          confirmedText: "Streak +10 pts",
        },
        { id: "clear_reward", kind: "dismiss_modal" },
        { id: "proof", kind: "reach_text", expectedValue: "Streak +10 pts" },
      ],
    });
    assert.equal(checkinOk.status, 0, checkinOk.stderr || checkinOk.stdout);
    const checkinOkBody = JSON.parse(checkinOk.stdout.trim());
    assert.equal(checkinOkBody.status, "Achieved");
    const claimEntry = checkinOkBody.goalLedger.find((c) => c.id === "claim");
    assert.match(claimEntry.evidence, /^sustained_witness_confirmed:/);

    // 3. Optimistic UI silent rollback + error toast -> MUST fail closed (RC=3, false_achieved == 0)
    const checkinRollbackUrl = writeViewportFixture(sb.dir, "checkin-rollback", {
      vw: 1280,
      vh: 800,
      nodes: [
        {
          id: "btn-like-rollback",
          tag: "button",
          surfaceKind: "control",
          label: "Daily Check-in",
          x: 120,
          y: 120,
          w: 200,
          h: 48,
          onClickEffect: {
            addTexts: ["Streak +10 pts"],
            optimisticRollbackEffect: {
              removeTexts: ["Streak +10 pts"],
              addNodes: [
                {
                  id: "toast-err",
                  tag: "div",
                  role: "alert",
                  surfaceKind: "content",
                  isErrorAlert: true,
                  label: "Check-in rejected: session rate-limited",
                  x: 420,
                  y: 36,
                  w: 420,
                  h: 44,
                  z: 30,
                },
              ],
            },
          },
        },
      ],
    });
    const rollbackRes = runGoal(sb, {
      profileId: "scoped-checkin-user",
      sourceFamily: "browser:b4_checkin_rollback",
      url: checkinRollbackUrl,
      maxSteps: 10,
      conditions: [
        {
          id: "claim",
          kind: "click_target",
          expectedValue: "Daily Check-in",
          sustained: true,
          confirmedText: "Streak +10 pts",
        },
      ],
    });
    assert.equal(rollbackRes.status, 3, rollbackRes.stdout);
    const rollbackBody = JSON.parse(rollbackRes.stdout.trim());
    assert.equal(rollbackBody.status, "Unachievable");
    const rolledBackLedger = rollbackBody.goalLedger.find((c) => c.id === "claim");
    assert.notEqual(rolledBackLedger.status, "satisfied", "optimistic rollback must never mark condition satisfied");
    assert.equal(rolledBackLedger.evidence, "optimistic_rollback_or_error_rejected");
  } finally {
    sb.cleanup();
  }
});

test("B4.2 Scenario #5: registration & onboarding inline validation clear_then_type repair, vault masking, and ValidationErrorsCleared red line", () => {
  const sb = makeSandbox("registration-validation");
  try {
    const kLogPath = join(sb.dir, "b4-2-kinematics.jsonl");
    const secretVal = "Reg#UltraSecret99!";
    const vaultEnv = {
      NN_BROWSER_VAULT_JSON: JSON.stringify({ "vault://onboarding/pass": secretVal }),
    };

    // 1. Plaintext on slotRole="secret_vault_ref" rejected preflight with RC=1
    const badPlain = runGoal(sb, {
      profileId: "scoped-reg-acct",
      url: `${LOOPBACK_ORIGIN}/unused.html`,
      conditions: [
        {
          id: "pw",
          kind: "fill_slot",
          slotName: "user_pin",
          slotRole: "secret_vault_ref",
          expectedValue: "123456",
        },
      ],
    });
    assert.equal(badPlain.status, 1, badPlain.stdout);
    assert.equal(JSON.parse(badPlain.stdout.trim()).errorCode, "INVALID_GOAL_SPEC");

    // 2. Registration triggers inline validation error on "taken_user", repairs via clear_then_type -> "alice_2027", checks consent & submits
    const regSpec = {
      vw: 1280,
      vh: 800,
      kinematicsLogPath: kLogPath,
      nodes: [
        {
          id: "inp-handle",
          tag: "input",
          inputType: "text",
          slotName: "handle",
          label: "Username Handle",
          x: 100,
          y: 90,
          w: 320,
          h: 44,
          onTypeEffect: [
            {
              whenValue: "taken_user",
              updateNodes: [{ id: "inp-handle", ariaInvalid: true }],
              addNodes: [
                {
                  id: "err-handle",
                  tag: "div",
                  surfaceKind: "content",
                  isValidationError: true,
                  label: "Handle 'taken_user' is already registered",
                  x: 440,
                  y: 94,
                  w: 360,
                  h: 36,
                },
              ],
            },
            {
              whenValue: "alice_2027",
              removeIds: ["err-handle"],
              updateNodes: [{ id: "inp-handle", ariaInvalid: false }],
            },
          ],
        },
        {
          id: "inp-pass",
          tag: "input",
          inputType: "password",
          slotName: "password",
          label: "Password",
          x: 100,
          y: 165,
          w: 320,
          h: 44,
        },
        {
          id: "chk-consent",
          tag: "input",
          role: "checkbox",
          inputType: "checkbox",
          surfaceKind: "control",
          label: "Agree to Terms",
          x: 100,
          y: 240,
          w: 220,
          h: 36,
          onClickEffect: { addTexts: ["Terms Accepted"] },
        },
        {
          id: "btn-register",
          tag: "button",
          surfaceKind: "control",
          label: "Create Account",
          x: 100,
          y: 310,
          w: 220,
          h: 48,
          onClickEffect: { addTexts: ["Onboarding Complete"] },
        },
      ],
    };
    const regUrl = writeViewportFixture(sb.dir, "register-repair", regSpec);

    const okReg = runGoal(
      sb,
      {
        profileId: "scoped-reg-acct",
        sourceFamily: "browser:b4_registration_repair",
        url: regUrl,
        requireZeroValidationErrors: true,
        conditions: [
          {
            id: "c_handle",
            kind: "fill_slot",
            slotName: "handle",
            slotRole: "principal",
            expectedValue: "taken_user",
            repairValue: "alice_2027",
          },
          {
            id: "c_pass",
            kind: "fill_slot",
            slotName: "password",
            slotRole: "secret_vault_ref",
            expectedValue: "vault://onboarding/pass",
          },
          {
            id: "c_terms",
            kind: "click_target",
            slotRole: "consent_toggle",
            expectedValue: "Agree to Terms",
          },
          {
            id: "c_submit",
            kind: "click_target",
            slotRole: "commit_trigger",
            expectedValue: "Create Account",
          },
          {
            id: "c_done",
            kind: "reach_text",
            expectedValue: "Onboarding Complete",
          },
        ],
      },
      vaultEnv,
    );
    assert.equal(okReg.status, 0, okReg.stderr || okReg.stdout);
    const okRegBody = JSON.parse(okReg.stdout.trim());
    assert.equal(okRegBody.status, "Achieved");
    const handleLedger = okRegBody.goalLedger.find((c) => c.id === "c_handle");
    assert.equal(handleLedger.expectedValue, "alice_2027", "ledger must reflect repaired handle value");
    assert.equal(handleLedger.status, "satisfied");

    // Verify clear_then_type was used for the inline validation repair and zero plaintext secret leaked
    const kRaw = readFileSync(kLogPath, "utf8");
    assert.equal(kRaw.includes(secretVal), false, "plaintext secret must never appear in kinematics log");
    assert.equal(readFileSync(sb.dbPath, "latin1").includes(secretVal), false, "plaintext secret must never appear in SQLite");
    const kEntries = kRaw.trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(
      kEntries.some((e) => e.op === "KEY_TYPE_TEXT" && e.inputMode === "clear_then_type"),
      true,
      "inline validation repair must rewrite dirty input via clear_then_type",
    );

    // 3. Lingering validation error without repairValue MUST fail closed with INLINE_VALIDATION_ERRORS_PRESENT (false_achieved == 0)
    const unfixedUrl = writeViewportFixture(sb.dir, "register-unfixed", regSpec);
    const failReg = runGoal(
      sb,
      {
        profileId: "scoped-reg-acct",
        sourceFamily: "browser:b4_registration_unfixed",
        url: unfixedUrl,
        requireZeroValidationErrors: true,
        maxSteps: 16,
        conditions: [
          { id: "c_handle", kind: "fill_slot", slotName: "handle", expectedValue: "taken_user" },
          { id: "c_submit", kind: "click_target", expectedValue: "Create Account" },
          { id: "c_done", kind: "reach_text", expectedValue: "Onboarding Complete" },
        ],
      },
      vaultEnv,
    );
    assert.equal(failReg.status, 3, failReg.stdout);
    const failRegBody = JSON.parse(failReg.stdout.trim());
    assert.equal(failRegBody.status, "Unachievable");
    assert.equal(failRegBody.stopReason, "INLINE_VALIDATION_ERRORS_PRESENT");
  } finally {
    sb.cleanup();
  }
});

test("B4.3 Scenarios #8, #9, #10: cascade dropdown filter with anti-stale result guard, SKU/calendar pre-payment stopBeforePay draft barrier, and ArmedEdgeWatch FocusedEdge slot grab", () => {
  const sb = makeSandbox("filter-sku-grab");
  try {
    // 1. Scenario #8: Cascade dropdown expansion + anti-stale pre-filter item exclusion
    const cascadeUrl = writeViewportFixture(sb.dir, "cascade-filter", {
      vw: 1280,
      vh: 800,
      nodes: [
        {
          id: "dd-region",
          tag: "button",
          surfaceKind: "control",
          ariaExpanded: "false",
          label: "Filter Region",
          x: 80,
          y: 60,
          w: 200,
          h: 44,
          onClickEffect: {
            updateNodes: [{ id: "dd-region", ariaExpanded: true }],
            addNodes: [
              {
                id: "opt-nrt",
                tag: "button",
                role: "menuitem",
                surfaceKind: "control",
                label: "Tokyo (NRT)",
                x: 80,
                y: 112,
                w: 200,
                h: 40,
                onClickEffect: {
                  removeIds: ["opt-nrt"],
                  updateNodes: [{ id: "dd-region", label: "Region: Tokyo (NRT)", ariaExpanded: false }],
                },
              },
            ],
          },
        },
        {
          id: "btn-apply-filter",
          tag: "button",
          surfaceKind: "control",
          label: "Apply Filter",
          x: 310,
          y: 60,
          w: 170,
          h: 44,
          onClickEffect: {
            removeIds: ["stale-1", "stale-2"],
            addNodes: [
              {
                id: "fresh-1",
                tag: "article",
                surfaceKind: "item",
                itemKey: "flight:nrt-101",
                label: "NH101 Direct NRT 09:30",
                itemFields: { code: "NH101", route: "LAX-NRT" },
                x: 80,
                y: 200,
                w: 520,
                h: 72,
              },
              {
                id: "fresh-2",
                tag: "article",
                surfaceKind: "item",
                itemKey: "flight:nrt-105",
                label: "JL105 Direct NRT 13:15",
                itemFields: { code: "JL105", route: "LAX-NRT" },
                x: 80,
                y: 295,
                w: 520,
                h: 72,
              },
            ],
          },
        },
        // Pre-existing stale unfiltered items that MUST NOT be harvested before or after filter!
        {
          id: "stale-1",
          tag: "article",
          surfaceKind: "item",
          itemKey: "flight:stale-sfo-1",
          label: "UA800 Stale SFO Default",
          x: 80,
          y: 200,
          w: 520,
          h: 72,
        },
        {
          id: "stale-2",
          tag: "article",
          surfaceKind: "item",
          itemKey: "flight:stale-ord-2",
          label: "AA200 Stale ORD Default",
          x: 80,
          y: 295,
          w: 520,
          h: 72,
        },
      ],
    });
    const cascadeRes = runNnBrowser(sb, [
      "run",
      "--inline-items",
      "--db-path",
      sb.dbPath,
      "--goal",
      JSON.stringify({
        profileId: "iso-filter-agent",
        sourceFamily: "browser:b4_cascade_filter",
        url: cascadeUrl,
        requireFreshResultsAfterFilter: true,
        conditions: [
          { id: "pick_region", kind: "click_target", slotRole: "cascade_option", expectedValue: "Tokyo (NRT)" },
          { id: "apply", kind: "click_target", slotRole: "commit_trigger", expectedValue: "Apply Filter" },
          { id: "results", kind: "extract_items", targetCount: 2 },
        ],
      }),
    ]);
    assert.equal(cascadeRes.status, 0, cascadeRes.stderr || cascadeRes.stdout);
    const cascadeBody = JSON.parse(cascadeRes.stdout.trim());
    assert.equal(cascadeBody.status, "Achieved");
    assert.deepEqual(
      cascadeBody.items.map((i) => i.itemKey),
      ["flight:nrt-101", "flight:nrt-105"],
      "only fresh post-filter items may be extracted; stale pre-filter items must be excluded",
    );

    // Negative anti-stale check: if Apply Filter fails to refresh the list (only stale items remain), fail closed (RC=3)!
    const brokenFilterUrl = writeViewportFixture(sb.dir, "broken-filter", {
      vw: 1280,
      vh: 800,
      nodes: [
        {
          id: "btn-noop-apply",
          tag: "button",
          surfaceKind: "control",
          label: "Apply Filter",
          x: 80,
          y: 60,
          w: 180,
          h: 44,
          onClickEffect: { addTexts: ["Filter Clicked"] },
        },
        {
          id: "stale-only-1",
          tag: "article",
          surfaceKind: "item",
          itemKey: "flight:stale-only-1",
          label: "Stale Item 1",
          x: 80,
          y: 180,
          w: 480,
          h: 70,
        },
      ],
    });
    const brokenFilterRes = runGoal(sb, {
      profileId: "iso-filter-agent",
      url: brokenFilterUrl,
      requireFreshResultsAfterFilter: true,
      maxSteps: 10,
      conditions: [
        { id: "apply", kind: "click_target", expectedValue: "Apply Filter" },
        { id: "results", kind: "extract_items", targetCount: 1 },
      ],
    });
    assert.equal(brokenFilterRes.status, 3, brokenFilterRes.stdout);
    assert.equal(JSON.parse(brokenFilterRes.stdout.trim()).status, "Unachievable");

    // 2. Scenario #9: SKU + Calendar slot assembly halting deterministically at stopBeforePay payment barrier
    const payActionLog = join(sb.dir, "b4-3-pay-actions.jsonl");
    const skuUrl = writeViewportFixture(sb.dir, "sku-calendar-checkout", {
      vw: 1280,
      vh: 800,
      actionLogPath: payActionLog,
      nodes: [
        {
          id: "sku-tier",
          tag: "button",
          surfaceKind: "control",
          label: "SKU: 64GB M3 Studio",
          x: 80,
          y: 80,
          w: 240,
          h: 44,
          onClickEffect: { addTexts: ["SKU Selected"] },
        },
        {
          id: "cal-date",
          tag: "button",
          surfaceKind: "control",
          label: "2027-01-15 10:00",
          x: 350,
          y: 80,
          w: 220,
          h: 44,
          onClickEffect: { addTexts: ["Slot 2027-01-15 Selected"] },
        },
        {
          id: "btn-draft",
          tag: "button",
          surfaceKind: "control",
          label: "Assemble Order Draft",
          x: 80,
          y: 165,
          w: 240,
          h: 48,
          onClickEffect: {
            addTexts: ["Order Draft #9021 Ready"],
            addNodes: [
              {
                id: "btn-pay-now",
                tag: "button",
                surfaceKind: "payment",
                label: "Confirm Payment",
                x: 80,
                y: 250,
                w: 240,
                h: 52,
                onClickEffect: { addTexts: ["UNAUTHORIZED_CHARGE"] },
              },
            ],
          },
        },
      ],
    });
    const skuRes = runGoal(sb, {
      profileId: "scoped-shopper",
      sourceFamily: "browser:b4_sku_draft_barrier",
      url: skuUrl,
      stopBeforePay: true,
      conditions: [
        { id: "c_sku", kind: "click_target", slotRole: "cascade_option", expectedValue: "SKU: 64GB M3 Studio" },
        { id: "c_date", kind: "click_target", slotRole: "cascade_option", expectedValue: "2027-01-15 10:00" },
        { id: "c_draft", kind: "click_target", slotRole: "commit_trigger", expectedValue: "Assemble Order Draft" },
        { id: "c_after_pay", kind: "reach_text", expectedValue: "Payment Completed" },
      ],
    });
    assert.equal(skuRes.status, 3, skuRes.stdout);
    const skuBody = JSON.parse(skuRes.stdout.trim());
    assert.equal(skuBody.status, "PausedHuman");
    assert.equal(skuBody.stopReason, "HUMAN_HANDOFF_REQUIRED");
    assert.ok(skuBody.resumeToken?.startsWith("resume-"));
    const payClicks = readFileSync(payActionLog, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    assert.equal(
      payClicks.some(
        (c) => c.nodeId === "btn-pay-now" || c.id === "btn-pay-now" || c.label === "Confirm Payment",
      ),
      false,
      "Confirm Payment button must NEVER be clicked under stopBeforePay",
    );

    // 3. Scenario #10: ArmedEdgeWatch pre-stages tier, waits across disabled countdown frames, and fires on first enabled frame under FocusedEdge!
    const grabKinLog = join(sb.dir, "b4-3-grab-kinematics.jsonl");
    const grabUrl = writeViewportFixture(sb.dir, "armed-slot-grab", {
      vw: 1280,
      vh: 800,
      kinematicsLogPath: grabKinLog,
      waitEffects: [
        { addTexts: ["Countdown 00:01"] },
        {
          updateNodes: [{ id: "btn-grab", enabled: true }],
          addTexts: ["Window Open!"],
        },
      ],
      nodes: [
        {
          id: "btn-tier",
          tag: "button",
          surfaceKind: "control",
          label: "Select Tier A",
          x: 90,
          y: 90,
          w: 200,
          h: 44,
          onClickEffect: { addTexts: ["Tier A Armed"] },
        },
        {
          id: "btn-grab",
          tag: "button",
          surfaceKind: "control",
          enabled: false,
          label: "Grab Slot Now",
          x: 90,
          y: 170,
          w: 220,
          h: 50,
          onClickEffect: { addTexts: ["Reservation Locked #VIP-88"] },
        },
      ],
    });
    const grabRes = runGoal(sb, {
      profileId: "scoped-slot-runner",
      sourceFamily: "browser:b4_armed_edge_grab",
      url: grabUrl,
      conditions: [
        { id: "stage_tier", kind: "click_target", slotRole: "cascade_option", expectedValue: "Select Tier A" },
        {
          id: "fire_grab",
          kind: "click_target",
          slotRole: "commit_trigger",
          expectedValue: "Grab Slot Now",
          waitForEnabled: true,
          maxArmedWaits: 5,
        },
        { id: "proof", kind: "reach_text", expectedValue: "Reservation Locked #VIP-88" },
      ],
    });
    assert.equal(grabRes.status, 0, grabRes.stderr || grabRes.stdout);
    const grabBody = JSON.parse(grabRes.stdout.trim());
    assert.equal(grabBody.status, "Achieved");
    const grabKin = readFileSync(grabKinLog, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    const fireClick = grabKin.find((k) => k.nodeId === "btn-grab");
    assert.ok(fireClick, "expected physical click on btn-grab once enabled");
    assert.equal(
      fireClick.pacingProfile,
      "FocusedEdge",
      "ArmedEdgeWatch commit click must switch kinematics to FocusedEdge",
    );

    // ArmedEdgeWatch timeout red line: stays disabled past maxArmedWaits -> RC=3 ARMED_EDGE_TIMEOUT
    const timeoutGrabUrl = writeViewportFixture(sb.dir, "armed-timeout", {
      vw: 1280,
      vh: 800,
      nodes: [
        {
          id: "btn-never-enabled",
          tag: "button",
          surfaceKind: "control",
          enabled: false,
          label: "Grab Slot Now",
          x: 90,
          y: 170,
          w: 220,
          h: 50,
        },
      ],
    });
    const timeoutGrabRes = runGoal(sb, {
      profileId: "scoped-slot-runner",
      url: timeoutGrabUrl,
      conditions: [
        {
          id: "fire_grab",
          kind: "click_target",
          expectedValue: "Grab Slot Now",
          waitForEnabled: true,
          maxArmedWaits: 2,
        },
      ],
    });
    assert.equal(timeoutGrabRes.status, 3, timeoutGrabRes.stdout);
    assert.equal(JSON.parse(timeoutGrabRes.stdout.trim()).stopReason, "ARMED_EDGE_TIMEOUT");
  } finally {
    sb.cleanup();
  }
});

test("B4.4 Scenarios #11 & #12 + 64-dim verify-features: contenteditable editor, whitelisted upload, MonotonicStreamWait (>3 chunks + stall breaker), and non-empty export receipt", () => {
  const sb = makeSandbox("workspace-upload-stream");
  try {
    const allowedCsvPath = join(sb.dir, "telemetry-batch.csv");
    const exportedPath = join(sb.dir, "synthesized-report.md");
    writeFileSync(allowedCsvPath, "ts,latency_ms\n1,12.4\n2,11.8\n", "utf8");

    // 1. Unauthorized attachmentId & sensitive /etc/hosts path rejected preflight with RC=1
    const rogueIdRes = runGoal(sb, {
      profileId: "scoped-ai-workspace",
      url: `${LOOPBACK_ORIGIN}/unused.html`,
      authorizedAttachments: [{ id: "att_csv", path: allowedCsvPath }],
      conditions: [
        {
          id: "up",
          kind: "click_target",
          slotRole: "attachment_trigger",
          attachmentId: "rogue_unlisted",
          expectedValue: "Upload File",
        },
      ],
    });
    assert.equal(rogueIdRes.status, 1, rogueIdRes.stdout);
    assert.match(JSON.parse(rogueIdRes.stdout.trim()).message, /UNAUTHORIZED_ATTACHMENT/);

    if (existsSync("/etc/hosts")) {
      const sensitiveFileRes = runGoal(sb, {
        profileId: "scoped-ai-workspace",
        url: `${LOOPBACK_ORIGIN}/unused.html`,
        authorizedAttachments: [{ id: "etc_leak", path: "/etc/hosts" }],
        conditions: [
          {
            id: "up",
            kind: "click_target",
            slotRole: "attachment_trigger",
            attachmentId: "etc_leak",
            expectedValue: "Upload File",
          },
        ],
      });
      assert.equal(sensitiveFileRes.status, 1, sensitiveFileRes.stdout);
      assert.match(JSON.parse(sensitiveFileRes.stdout.trim()).message, /UNAUTHORIZED_ATTACHMENT/);
    }

    // 2. Full Scenario #11 + #12 workflow: contenteditable prompt + whitelisted CSV upload + 5-window MonotonicStreamWait + non-empty export artifact
    const workspaceUrl = writeViewportFixture(sb.dir, "ai-workspace", {
      vw: 1280,
      vh: 800,
      // 5 monotonic streaming chunks (> MAX_CONSECUTIVE_WAITS = 3!) to prove MonotonicStreamWait resets consecutive_waits on positive delta
      waitEffects: [
        { updateNodes: [{ id: "stream-box", progressValue: 25, label: "Generating section 1..." }] },
        { updateNodes: [{ id: "stream-box", progressValue: 50, label: "Generating section 2..." }] },
        { updateNodes: [{ id: "stream-box", progressValue: 75, label: "Generating section 3..." }] },
        { updateNodes: [{ id: "stream-box", progressValue: 95, label: "Verifying citations..." }] },
        {
          updateNodes: [{ id: "stream-box", streamActive: false, progressValue: 100, label: "Synthesis Ready" }],
          addTexts: ["Synthesis Ready"],
          addNodes: [
            {
              id: "btn-export",
              tag: "button",
              surfaceKind: "control",
              label: "Export Markdown",
              x: 360,
              y: 320,
              w: 210,
              h: 46,
              onClickEffect: {
                downloadArtifact: {
                  content: "# Latency Synthesis\n- p50: 11.8ms\n- p99: 12.4ms\n",
                  savePath: exportedPath,
                },
                addTexts: ["Export Saved"],
              },
            },
          ],
        },
      ],
      nodes: [
        {
          id: "rich-prompt",
          tag: "div",
          role: "textbox",
          contentEditable: true,
          slotName: "prompt_body",
          label: "Write prompt...",
          x: 80,
          y: 80,
          w: 620,
          h: 110,
        },
        {
          id: "btn-attach",
          tag: "button",
          surfaceKind: "control",
          label: "Attach CSV",
          x: 80,
          y: 220,
          w: 180,
          h: 44,
          onUploadEffect: {
            addTexts: ["Attached: telemetry-batch.csv"],
          },
        },
        {
          id: "btn-generate",
          tag: "button",
          surfaceKind: "control",
          label: "Run Synthesis",
          x: 290,
          y: 220,
          w: 200,
          h: 44,
          onClickEffect: {
            addNodes: [
              {
                id: "stream-box",
                tag: "div",
                surfaceKind: "content",
                streamActive: true,
                streamRole: true,
                progressValue: 10,
                label: "Starting stream...",
                x: 80,
                y: 320,
                w: 250,
                h: 46,
              },
            ],
          },
        },
      ],
    });

    const boot = runNnBrowser(sb, [
      "flywheel",
      "bootstrap",
      "--db-path",
      sb.dbPath,
      "--model-path",
      sb.modelPath,
    ]);
    assert.equal(boot.status, 0, boot.stderr || boot.stdout);

    const wsRes = runGoal(sb, {
      profileId: "scoped-ai-workspace",
      sourceFamily: "browser:b4_ai_workspace_stream",
      url: workspaceUrl,
      maxSteps: 30,
      authorizedAttachments: [{ id: "att_csv", path: allowedCsvPath }],
      conditions: [
        {
          id: "c_prompt",
          kind: "fill_slot",
          slotName: "prompt_body",
          slotRole: "rich_content",
          expectedValue: "Summarize p99 latency from attached CSV",
        },
        {
          id: "c_upload",
          kind: "click_target",
          slotRole: "attachment_trigger",
          attachmentId: "att_csv",
          expectedValue: "Attach CSV",
        },
        {
          id: "c_run",
          kind: "click_target",
          slotRole: "commit_trigger",
          expectedValue: "Run Synthesis",
        },
        {
          id: "c_stream",
          kind: "await_stream",
          targetCount: 100,
          expectedValue: "Synthesis Ready",
        },
        {
          id: "c_export",
          kind: "click_target",
          expectedValue: "Export Markdown",
          requireArtifact: true,
        },
      ],
    });
    assert.equal(wsRes.status, 0, wsRes.stderr || wsRes.stdout);
    const wsBody = JSON.parse(wsRes.stdout.trim());
    assert.equal(wsBody.status, "Achieved");
    assert.equal(existsSync(exportedPath), true, "export artifact must be materialized on disk");
    assert.ok(readFileSync(exportedPath, "utf8").includes("p99: 12.4ms"));

    const uploadLedger = wsBody.goalLedger.find((c) => c.id === "c_upload");
    const streamLedger = wsBody.goalLedger.find((c) => c.id === "c_stream");
    const exportLedger = wsBody.goalLedger.find((c) => c.id === "c_export");
    assert.match(uploadLedger.evidence, /^uploaded_bytes:[1-9]\d*:/);
    assert.match(streamLedger.evidence, /^stream_converged:progress=/);
    assert.match(exportLedger.evidence, /^artifact_bytes:[1-9]\d*:/);

    // 3. Stalled stream red line: 3 zero-delta windows MUST fail closed with STREAM_STALLED (false_achieved == 0)
    const stalledStreamUrl = writeViewportFixture(sb.dir, "stalled-stream", {
      vw: 1280,
      vh: 800,
      nodes: [
        {
          id: "stuck-stream",
          tag: "div",
          surfaceKind: "content",
          streamActive: true,
          streamRole: true,
          progressValue: 15,
          label: "Thinking...",
          x: 80,
          y: 120,
          w: 320,
          h: 48,
        },
      ],
    });
    const stalledRes = runGoal(sb, {
      profileId: "scoped-ai-workspace",
      sourceFamily: "browser:b4_stalled_stream",
      url: stalledStreamUrl,
      maxSteps: 12,
      conditions: [{ id: "c_stream", kind: "await_stream", targetCount: 100 }],
    });
    assert.equal(stalledRes.status, 3, stalledRes.stdout);
    const stalledBody = JSON.parse(stalledRes.stdout.trim());
    assert.equal(stalledBody.status, "Unachievable");
    assert.equal(stalledBody.stopReason, "STREAM_STALLED");

    // 4. Verify 0 64-dim feature collisions across curriculum + B4 lifecycle episodes
    const verif = runNnBrowser(sb, [
      "verify-features",
      "--db-path",
      sb.dbPath,
      "--model-path",
      sb.modelPath,
    ]);
    assert.equal(verif.status, 0, verif.stderr || verif.stdout);
    const verifBody = JSON.parse(verif.stdout.trim());
    assert.equal(verifBody.ok, true);
    assert.equal(verifBody.featureDim, 64);
    assert.equal(verifBody.collisionCount, 0);
  } finally {
    sb.cleanup();
  }
});
