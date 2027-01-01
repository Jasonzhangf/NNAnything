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
import { DatabaseSync } from "node:sqlite";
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
  const dir = mkdtempSync(join(tmpdir(), `nn-browser-b2-${prefix}-`));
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
      NODE_OPTIONS: sb.nodeOptions,
      ...extraEnv,
    },
  });
}

test("B2.1 3-tier profile gate refuses personal profiles, pauses Tier0_Ephemeral on login wall, and unlocks Tier1_ScopedAccount", () => {
  const sb = makeSandbox("profile-tiers");
  try {
    const loginUrl = writeViewportFixture(sb.dir, "portal-login", {
      vw: 1280,
      vh: 800,
      nodes: [
        {
          id: "user-input",
          tag: "input",
          role: "textbox",
          inputType: "text",
          surfaceKind: "input",
          slotName: "username",
          label: "Email or Handle",
          x: 180,
          y: 160,
          w: 280,
          h: 44,
        },
        {
          id: "pass-input",
          tag: "input",
          role: "textbox",
          inputType: "password",
          slotName: "password",
          label: "Account Password",
          x: 180,
          y: 230,
          w: 280,
          h: 44,
        },
        {
          id: "signin-btn",
          tag: "button",
          role: "button",
          surfaceKind: "control",
          label: "Sign In",
          x: 180,
          y: 300,
          w: 160,
          h: 44,
          onClickEffect: {
            removeIds: ["user-input", "pass-input", "signin-btn"],
            addTexts: ["Workspace Authenticated"],
          },
        },
      ],
    });

    // 1. Personal/Default profiles remain hard-refused with RC=4 before DB creation
    for (const forbidden of ["Default", "Profile 1", "Personal"]) {
      const badDb = join(sb.dir, `forbidden-${forbidden.replace(/\s+/g, "_")}.sqlite3`);
      const refused = runNnBrowser(sb, [
        "run",
        "--db-path",
        badDb,
        "--model-path",
        sb.modelPath,
        "--goal",
        JSON.stringify({
          profileId: forbidden,
          url: loginUrl,
          conditions: [{ id: "r1", kind: "reach_text", expectedValue: "Workspace Authenticated" }],
        }),
      ]);
      assert.equal(refused.status, 4, refused.stdout);
      assert.equal(JSON.parse(refused.stdout.trim()).errorCode, "FORBIDDEN_DEFAULT_PROFILE");
      assert.equal(existsSync(badDb), false, "forbidden profile must be rejected preflight");
    }

    // 2. media-default cannot escalate to Tier1_ScopedAccount
    const mediaEscalation = runNnBrowser(sb, [
      "run",
      "--db-path",
      join(sb.dir, "media-esc.sqlite3"),
      "--model-path",
      sb.modelPath,
      "--goal",
      JSON.stringify({
        profileId: "media-default",
        profileTier: "Tier1_ScopedAccount",
        url: loginUrl,
        conditions: [{ id: "r1", kind: "reach_text", expectedValue: "Workspace Authenticated" }],
      }),
    ]);
    assert.equal(mediaEscalation.status, 4, mediaEscalation.stdout);
    assert.equal(JSON.parse(mediaEscalation.stdout.trim()).errorCode, "INVALID_PROFILE_TIER");

    // 3. Tier0_Ephemeral pauses immediately on exposed password auth barrier
    const vaultEnv = {
      NN_BROWSER_VAULT_JSON: JSON.stringify({
        portal: { password: "ScopedLogin#991" },
      }),
    };
    const tier0 = runNnBrowser(
      sb,
      [
        "run",
        "--run-id",
        "b2-tier0-pause",
        "--db-path",
        sb.dbPath,
        "--model-path",
        sb.modelPath,
        "--goal",
        JSON.stringify({
          profileId: "iso-ephemeral-guest",
          url: loginUrl,
          conditions: [
            { id: "u1", kind: "fill_slot", slotName: "username", expectedValue: "agent@example.org" },
            { id: "p1", kind: "fill_slot", slotName: "password", expectedValue: "vault://portal/password" },
            { id: "c1", kind: "click_target", expectedValue: "Sign In" },
            { id: "r1", kind: "reach_text", expectedValue: "Workspace Authenticated" },
          ],
        }),
      ],
      vaultEnv,
    );
    assert.equal(tier0.status, 3, tier0.stderr || tier0.stdout);
    const tier0Trace = JSON.parse(tier0.stdout.trim());
    assert.equal(tier0Trace.profileTier, "Tier0_Ephemeral");
    assert.equal(tier0Trace.status, "PausedHuman");
    assert.equal(tier0Trace.stopReason, "HUMAN_HANDOFF_REQUIRED");
    assert.ok(tier0Trace.resumeToken?.startsWith("resume-"), "PausedHuman must mint a resumeToken");

    // 4. Tier1_ScopedAccount (scoped-* prefix) logs in end-to-end on the exact same login wall
    const tier1 = runNnBrowser(
      sb,
      [
        "run",
        "--run-id",
        "b2-tier1-login",
        "--db-path",
        sb.dbPath,
        "--model-path",
        sb.modelPath,
        "--goal",
        JSON.stringify({
          profileId: "scoped-portal-bot",
          url: loginUrl,
          sourceFamily: "verif:b2_scoped_login",
          splitBucket: "verification",
          conditions: [
            { id: "u1", kind: "fill_slot", slotName: "username", expectedValue: "agent@example.org" },
            { id: "p1", kind: "fill_slot", slotName: "password", expectedValue: "vault://portal/password" },
            { id: "c1", kind: "click_target", expectedValue: "Sign In" },
            { id: "r1", kind: "reach_text", expectedValue: "Workspace Authenticated" },
          ],
        }),
      ],
      vaultEnv,
    );
    assert.equal(tier1.status, 0, tier1.stderr || tier1.stdout);
    const tier1Trace = JSON.parse(tier1.stdout.trim());
    assert.equal(tier1Trace.profileTier, "Tier1_ScopedAccount");
    assert.equal(tier1Trace.status, "Achieved");
    assert.equal(tier1Trace.stopReason, "GOAL_ACHIEVED");
    assert.equal(tier1Trace.resumeToken, null);
  } finally {
    sb.cleanup();
  }
});

test("B2.2 vault:// zero-plaintext audit: preflight rejection, dirty password overwrite, OTP fill, and 0-byte secret leakage", () => {
  const sb = makeSandbox("vault-zero-leak");
  try {
    const PASSWORD_SECRET = "Sup3r$ecret#2027_NoLeak!";
    const OTP_SECRET = "849201";
    const DIRTY_AUTOFILL = "StaleWrongAutofillPwd88!";
    const kinematicsLogPath = join(sb.dir, "vault-kinematics.jsonl");

    const authUrl = writeViewportFixture(sb.dir, "vault-2fa", {
      vw: 1280,
      vh: 800,
      kinematicsLogPath,
      nodes: [
        {
          id: "pwd-box",
          tag: "input",
          role: "textbox",
          inputType: "password",
          slotName: "password",
          label: "Password",
          value: DIRTY_AUTOFILL,
          x: 160,
          y: 150,
          w: 280,
          h: 44,
        },
        {
          id: "otp-box",
          tag: "input",
          role: "textbox",
          inputType: "text",
          slotName: "otp",
          label: "One-Time Code",
          x: 160,
          y: 220,
          w: 280,
          h: 44,
        },
        {
          id: "verify-btn",
          tag: "button",
          role: "button",
          surfaceKind: "control",
          label: "Verify 2FA",
          x: 160,
          y: 290,
          w: 180,
          h: 44,
          onClickEffect: {
            removeIds: ["pwd-box", "otp-box", "verify-btn"],
            addTexts: ["2FA Session Established"],
          },
        },
      ],
    });

    // 1. Plaintext secret in GoalSpec is rejected preflight before DB creation
    const leakDb = join(sb.dir, "never-created.sqlite3");
    const preflightReject = runNnBrowser(sb, [
      "run",
      "--db-path",
      leakDb,
      "--model-path",
      sb.modelPath,
      "--goal",
      JSON.stringify({
        profileId: "scoped-2fa-bot",
        url: authUrl,
        conditions: [
          { id: "p1", kind: "fill_slot", slotName: "password", expectedValue: PASSWORD_SECRET },
        ],
      }),
    ]);
    assert.equal(preflightReject.status, 1, preflightReject.stdout);
    assert.equal(JSON.parse(preflightReject.stdout.trim()).errorCode, "INVALID_GOAL_SPEC");
    assert.equal(existsSync(leakDb), false, "plaintext secret GoalSpec must never touch SQLite");

    // 2. Unresolved vault:// handle fails closed at actuation with VAULT_HANDLE_UNRESOLVED
    const unresolvedDb = join(sb.dir, "unresolved.sqlite3");
    const unresolvedRes = runNnBrowser(
      sb,
      [
        "run",
        "--run-id",
        "b2-unresolved-vault",
        "--db-path",
        unresolvedDb,
        "--model-path",
        sb.modelPath,
        "--goal",
        JSON.stringify({
          profileId: "scoped-2fa-bot",
          url: authUrl,
          maxSteps: 6,
          conditions: [
            { id: "p1", kind: "fill_slot", slotName: "password", expectedValue: "vault://missing/pwd" },
          ],
        }),
      ],
      { NN_BROWSER_VAULT_JSON: "{}" },
    );
    assert.equal(unresolvedRes.status, 3, unresolvedRes.stdout);
    const unresolvedTrace = JSON.parse(unresolvedRes.stdout.trim());
    assert.ok(
      unresolvedTrace.steps.some((s) => s.refusalCode === "VAULT_HANDLE_UNRESOLVED"),
      "missing vault key must emit VAULT_HANDLE_UNRESOLVED receipt",
    );

    // 3. Full dirty-password clear_then_type + OTP login via vault file
    const vaultFile = join(sb.dir, "vault.json");
    writeFileSync(
      vaultFile,
      JSON.stringify({
        portal: {
          password: PASSWORD_SECRET,
          otp: OTP_SECRET,
        },
      }),
      "utf8",
    );

    const okRes = runNnBrowser(
      sb,
      [
        "run",
        "--run-id",
        "b2-vault-clean",
        "--db-path",
        sb.dbPath,
        "--model-path",
        sb.modelPath,
        "--goal",
        JSON.stringify({
          profileId: "scoped-2fa-bot",
          url: authUrl,
          conditions: [
            { id: "p1", kind: "fill_slot", slotName: "password", expectedValue: "vault://portal/password" },
            { id: "o1", kind: "fill_slot", slotName: "otp", expectedValue: "vault://portal/otp" },
            { id: "c1", kind: "click_target", expectedValue: "Verify 2FA" },
            { id: "r1", kind: "reach_text", expectedValue: "2FA Session Established" },
          ],
        }),
      ],
      { NN_BROWSER_VAULT_FILE: vaultFile },
    );
    assert.equal(okRes.status, 0, okRes.stderr || okRes.stdout);
    const okTrace = JSON.parse(okRes.stdout.trim());
    assert.equal(okTrace.status, "Achieved");
    const typeSteps = okTrace.steps.filter((s) => s.op === "KEY_TYPE_TEXT");
    assert.equal(typeSteps.length, 2);
    assert.ok(typeSteps.every((s) => s.echoMatched === true));

    const kLines = readFileSync(kinematicsLogPath, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    const pwdTypeLog = kLines.find(
      (k) => k.op === "KEY_TYPE_TEXT" && k.vaultHandle === "vault://portal/password",
    );
    assert.ok(pwdTypeLog, "kinematics log must record redacted vault handle");
    assert.equal(pwdTypeLog.inputMode, "clear_then_type", "dirty password must trigger clear_then_type via <redacted:non_empty>");
    assert.equal(pwdTypeLog.redacted, true);
    assert.equal(pwdTypeLog.delaysMs, undefined, "redacted keystroke log must omit per-char timing array");

    // 4. Exhaustive raw byte audit across stdout, trace CLI, kinematics log, SQLite DB, and WAL
    const traceCli = runNnBrowser(sb, ["trace", "--run-id", "b2-vault-clean", "--db-path", sb.dbPath, "--items"]);
    assert.equal(traceCli.status, 0);

    const blobsToScan = [
      ["run.stdout", Buffer.from(okRes.stdout, "utf8")],
      ["trace.stdout", Buffer.from(traceCli.stdout, "utf8")],
      ["kinematics.jsonl", readFileSync(kinematicsLogPath)],
      ["state.sqlite3", readFileSync(sb.dbPath)],
    ];
    for (const suffix of ["-wal", "-shm"]) {
      if (existsSync(sb.dbPath + suffix)) {
        blobsToScan.push([`state.sqlite3${suffix}`, readFileSync(sb.dbPath + suffix)]);
      }
    }
    for (const [label, buf] of blobsToScan) {
      const text = buf.toString("latin1");
      assert.equal(text.includes(PASSWORD_SECRET), false, `secret password leaked into ${label}`);
      assert.equal(text.includes(OTP_SECRET), false, `secret OTP leaked into ${label}`);
      assert.equal(
        label === "kinematics.jsonl" ? false : text.includes(DIRTY_AUTOFILL),
        false,
        `dirty autofill password leaked into ${label}`,
      );
    }
  } finally {
    sb.cleanup();
  }
});

test("B2.3 bounded ContextStack (depth <= 4): OAuth popup auto-close, multi-card child_tab drill-down + pop, and depth>4 overflow guard", () => {
  const sb = makeSandbox("context-stack");
  try {
    // (a) OAuth SSO popup at scrolled root anchor -> Authorize closes popup & restores parent scrollY
    const ssoUrl = writeViewportFixture(sb.dir, "sso-root", {
      vw: 1280,
      vh: 800,
      nodes: [
        { id: "header", tag: "h1", surfaceKind: "content", label: "Enterprise Console", x: 80, y: 60, w: 320, h: 44 },
        {
          id: "sso-btn",
          tag: "button",
          role: "button",
          surfaceKind: "control",
          label: "Continue with SSO",
          x: 140,
          y: 980,
          w: 220,
          h: 46,
          onClickEffect: {
            openChildWindow: {
              layerKind: "oauth_popup",
              nodes: [
                {
                  id: "oauth-title",
                  tag: "h2",
                  surfaceKind: "content",
                  label: "IdP Consent Popup",
                  x: 60,
                  y: 60,
                  w: 280,
                  h: 40,
                },
                {
                  id: "oauth-approve",
                  tag: "button",
                  role: "button",
                  surfaceKind: "control",
                  label: "Authorize Access",
                  x: 80,
                  y: 150,
                  w: 200,
                  h: 44,
                  onClickEffect: {
                    closeChildWindow: true,
                    parentEffect: {
                      removeIds: ["sso-btn"],
                      addTexts: ["SSO Session Active"],
                    },
                  },
                },
              ],
            },
          },
        },
      ],
    });

    const ssoRes = runNnBrowser(sb, [
      "run",
      "--run-id",
      "b2-sso-popup",
      "--db-path",
      sb.dbPath,
      "--model-path",
      sb.modelPath,
      "--goal",
      JSON.stringify({
        profileId: "scoped-sso-worker",
        url: ssoUrl,
        conditions: [
          { id: "c_open", kind: "click_target", expectedValue: "Continue with SSO" },
          { id: "c_auth", kind: "click_target", expectedValue: "Authorize Access" },
          { id: "r_done", kind: "reach_text", expectedValue: "SSO Session Active" },
        ],
      }),
    ]);
    assert.equal(ssoRes.status, 0, ssoRes.stderr || ssoRes.stdout);
    const ssoTrace = JSON.parse(ssoRes.stdout.trim());
    assert.equal(ssoTrace.status, "Achieved");
    const popupFrame = ssoTrace.frames.find((f) => f.surfaceLayerKind === "oauth_popup");
    assert.ok(popupFrame, "trace must record oauth_popup frame");
    assert.equal(popupFrame.stackDepth, 2);
    assert.ok(popupFrame.anchorScrollY > 200, `expected anchorScrollY > 200, got ${popupFrame.anchorScrollY}`);
    const finalSsoFrame = ssoTrace.frames.at(-1);
    assert.equal(finalSsoFrame.stackDepth, 1);
    assert.equal(finalSsoFrame.surfaceLayerKind, "root_page");
    assert.equal(finalSsoFrame.scrollY, popupFrame.anchorScrollY, "parent scrollY must be restored after popup pop");

    // (b) Feed multi-card drill-down into child_tab -> BROWSER_NAV_OP("close_child_and_pop") -> second card
    const feedUrl = writeViewportFixture(sb.dir, "feed-root", {
      vw: 1280,
      vh: 800,
      nodes: [
        { id: "feed-top", tag: "h1", surfaceKind: "content", label: "Community Feed", x: 80, y: 50, w: 320, h: 44 },
        {
          id: "card-alpha",
          tag: "a",
          role: "link",
          surfaceKind: "control",
          label: "Open Post Alpha",
          x: 120,
          y: 940,
          w: 240,
          h: 46,
          onClickEffect: {
            openChildWindow: {
              layerKind: "child_tab",
              visibleTexts: ["Alpha Full Thread Loaded"],
              nodes: [
                { id: "alpha-h1", tag: "h1", surfaceKind: "content", label: "Alpha Full Thread Loaded", x: 80, y: 80, w: 360, h: 44 },
              ],
            },
          },
        },
        {
          id: "card-beta",
          tag: "a",
          role: "link",
          surfaceKind: "control",
          label: "Open Post Beta",
          x: 120,
          y: 1020,
          w: 240,
          h: 46,
          onClickEffect: {
            openChildWindow: {
              layerKind: "child_tab",
              visibleTexts: ["Beta Full Thread Loaded"],
              nodes: [
                { id: "beta-h1", tag: "h1", surfaceKind: "content", label: "Beta Full Thread Loaded", x: 80, y: 80, w: 360, h: 44 },
              ],
            },
          },
        },
      ],
    });

    const feedRes = runNnBrowser(sb, [
      "run",
      "--run-id",
      "b2-feed-drilldown",
      "--db-path",
      sb.dbPath,
      "--model-path",
      sb.modelPath,
      "--goal",
      JSON.stringify({
        profileId: "iso-feed-reader",
        url: feedUrl,
        conditions: [
          { id: "c_a", kind: "click_target", expectedValue: "Open Post Alpha" },
          { id: "r_a", kind: "reach_text", expectedValue: "Alpha Full Thread Loaded" },
          { id: "c_b", kind: "click_target", expectedValue: "Open Post Beta" },
          { id: "r_b", kind: "reach_text", expectedValue: "Beta Full Thread Loaded" },
        ],
      }),
    ]);
    assert.equal(feedRes.status, 0, feedRes.stderr || feedRes.stdout);
    const feedTrace = JSON.parse(feedRes.stdout.trim());
    assert.equal(feedTrace.status, "Achieved");
    assert.ok(
      feedTrace.steps.some((s) => s.op === "BROWSER_NAV_OP" && s.noEffect === false),
      "child_tab with no remaining open actions must pop back to parent feed via BROWSER_NAV_OP",
    );
    const childFrames = feedTrace.frames.filter((f) => f.surfaceLayerKind === "child_tab");
    assert.equal(childFrames.length, 2, "must visit child_tab for Alpha and child_tab for Beta");

    // (c) ContextStack depth > 4 fails closed with CONTEXT_STACK_OVERFLOW
    const makeNestedLevel = (depth) => ({
      layerKind: "child_tab",
      nodes: [
        {
          id: `nest-btn-${depth}`,
          tag: "button",
          role: "button",
          surfaceKind: "control",
          label: `Open Level ${depth + 1}`,
          x: 100,
          y: 120,
          w: 220,
          h: 44,
          onClickEffect:
            depth <= 4
              ? { openChildWindow: makeNestedLevel(depth + 1) }
              : { addTexts: ["Unreachable Depth 6"] },
        },
      ],
    });
    const overflowUrl = writeViewportFixture(sb.dir, "stack-overflow", {
      vw: 1280,
      vh: 800,
      nodes: makeNestedLevel(1).nodes,
    });
    const overflowRes = runNnBrowser(sb, [
      "run",
      "--run-id",
      "b2-stack-overflow",
      "--db-path",
      sb.dbPath,
      "--model-path",
      sb.modelPath,
      "--goal",
      JSON.stringify({
        profileId: "iso-overflow-guard",
        url: overflowUrl,
        conditions: [
          { id: "c2", kind: "click_target", expectedValue: "Open Level 2" },
          { id: "c3", kind: "click_target", expectedValue: "Open Level 3" },
          { id: "c4", kind: "click_target", expectedValue: "Open Level 4" },
          { id: "c5", kind: "click_target", expectedValue: "Open Level 5" },
          { id: "r6", kind: "reach_text", expectedValue: "Unreachable Depth 6" },
        ],
      }),
    ]);
    assert.equal(overflowRes.status, 3, overflowRes.stderr || overflowRes.stdout);
    const overflowTrace = JSON.parse(overflowRes.stdout.trim());
    assert.equal(overflowTrace.status, "Unachievable");
    assert.equal(overflowTrace.observationFailure?.errorCode, "CONTEXT_STACK_OVERFLOW");
  } finally {
    sb.cleanup();
  }
});

test("B2.4 ResumeToken checkpointing, cross-profile hijack refusal, anchorScrollY restoration & one-time consumption", () => {
  const sb = makeSandbox("resume-token");
  try {
    const actionLogPath = join(sb.dir, "resume-actions.jsonl");
    const step1Url = writeViewportFixture(sb.dir, "ticket-checkout", {
      vw: 1280,
      vh: 800,
      actionLogPath,
      nodes: [
        {
          id: "promo-input",
          tag: "input",
          role: "textbox",
          inputType: "text",
          surfaceKind: "input",
          slotName: "promo",
          label: "Promo Code",
          x: 140,
          y: 120,
          w: 240,
          h: 44,
        },
        {
          id: "lock-seat-btn",
          tag: "button",
          role: "button",
          surfaceKind: "control",
          label: "Lock Seat",
          x: 140,
          y: 940,
          w: 200,
          h: 46,
          onClickEffect: {
            addNodes: [
              {
                id: "captcha-wall",
                tag: "div",
                surfaceKind: "content",
                fixed: true,
                label: "请先拖动滑块完成拼图",
                x: 220,
                y: 220,
                w: 360,
                h: 64,
                z: 40,
              },
            ],
          },
        },
      ],
    });

    // 1. Run 1 satisfies promo + Lock Seat at scrollY > 180, then hits CAPTCHA -> PausedHuman + resumeToken
    const run1 = runNnBrowser(sb, [
      "run",
      "--run-id",
      "b2-ticket-part1",
      "--db-path",
      sb.dbPath,
      "--model-path",
      sb.modelPath,
      "--goal",
      JSON.stringify({
        profileId: "scoped-ticket-bot",
        url: step1Url,
        conditions: [
          { id: "c_promo", kind: "fill_slot", slotName: "promo", expectedValue: "VIP2027" },
          { id: "c_lock", kind: "click_target", expectedValue: "Lock Seat" },
          { id: "c_claim", kind: "click_target", expectedValue: "Claim Ticket Receipt" },
          { id: "r_issued", kind: "reach_text", expectedValue: "Ticket Issued" },
        ],
      }),
    ]);
    assert.equal(run1.status, 3, run1.stderr || run1.stdout);
    const trace1 = JSON.parse(run1.stdout.trim());
    assert.equal(trace1.status, "PausedHuman");
    assert.equal(trace1.stopReason, "RISK_CONTROL_DETECTED");
    const token = trace1.resumeToken;
    assert.ok(token?.startsWith("resume-"), `expected resumeToken, got ${token}`);

    const satisfiedInRun1 = trace1.goalLedger.filter((c) => c.status === "satisfied").map((c) => c.id);
    assert.deepEqual(satisfiedInRun1, ["c_promo", "c_lock"]);
    const pausedScrollY = trace1.frames.at(-1).scrollY;
    assert.ok(pausedScrollY > 150, `expected paused scrollY > 150, got ${pausedScrollY}`);

    // 2. Cross-profile hijack attempt is hard-refused with RC=4 without consuming token
    const hijack = runNnBrowser(sb, [
      "run",
      "--db-path",
      sb.dbPath,
      "--model-path",
      sb.modelPath,
      "--resume-token",
      token,
      "--goal",
      JSON.stringify({
        profileId: "scoped-hijacker-bot",
        url: step1Url,
        conditions: [
          { id: "c_promo", kind: "fill_slot", slotName: "promo", expectedValue: "VIP2027" },
          { id: "c_lock", kind: "click_target", expectedValue: "Lock Seat" },
          { id: "c_claim", kind: "click_target", expectedValue: "Claim Ticket Receipt" },
          { id: "r_issued", kind: "reach_text", expectedValue: "Ticket Issued" },
        ],
      }),
    ]);
    assert.equal(hijack.status, 4, hijack.stdout);
    assert.equal(JSON.parse(hijack.stdout.trim()).errorCode, "RESUME_PROFILE_MISMATCH");

    // 3. Human clears CAPTCHA on the page; both Lock Seat (already satisfied) and Claim Ticket Receipt sit at y=940
    writeViewportFixture(sb.dir, "ticket-checkout", {
      vw: 1280,
      vh: 800,
      actionLogPath,
      nodes: [
        {
          id: "promo-input",
          tag: "input",
          role: "textbox",
          inputType: "text",
          surfaceKind: "input",
          slotName: "promo",
          label: "Promo Code",
          value: "VIP2027",
          x: 140,
          y: 120,
          w: 240,
          h: 44,
        },
        {
          id: "lock-seat-btn",
          tag: "button",
          role: "button",
          surfaceKind: "control",
          label: "Lock Seat",
          x: 140,
          y: 940,
          w: 200,
          h: 46,
        },
        {
          id: "claim-receipt-btn",
          tag: "button",
          role: "button",
          surfaceKind: "control",
          label: "Claim Ticket Receipt",
          x: 370,
          y: 940,
          w: 230,
          h: 46,
          onClickEffect: { addTexts: ["Ticket Issued"] },
        },
      ],
    });

    // Resume using ONLY --resume-token (no --goal required!)
    const run2 = runNnBrowser(sb, [
      "run",
      "--run-id",
      "b2-ticket-resumed",
      "--db-path",
      sb.dbPath,
      "--model-path",
      sb.modelPath,
      "--resume-token",
      token,
    ]);
    assert.equal(run2.status, 0, run2.stderr || run2.stdout);
    const trace2 = JSON.parse(run2.stdout.trim());
    assert.equal(trace2.status, "Achieved");
    assert.equal(trace2.resumedFromToken, token);
    assert.equal(trace2.frames[0].scrollY, pausedScrollY, "resumed run must restore checkpoint anchorScrollY");
    assert.equal(
      trace2.steps.some((s) => s.op === "WHEEL_SCROLL"),
      false,
      "restored anchorScrollY must expose bottom buttons without redundant scrolling",
    );
    assert.equal(trace2.steps[0].op, "MOUSE_CLICK_AT");
    assert.equal(trace2.steps[1].op, "STOP_ACHIEVED");

    const allClicks = readFileSync(actionLogPath, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    const lockSeatClicks = allClicks.filter((c) => c.label === "Lock Seat");
    const claimClicks = allClicks.filter((c) => c.label === "Claim Ticket Receipt");
    assert.equal(lockSeatClicks.length, 1, "already-satisfied Lock Seat must not be clicked again on resume");
    assert.equal(claimClicks.length, 1, "pending Claim Ticket Receipt must be clicked on resume");

    // 4. Consumed resumeToken cannot be replayed
    const replay = runNnBrowser(sb, [
      "run",
      "--db-path",
      sb.dbPath,
      "--model-path",
      sb.modelPath,
      "--resume-token",
      token,
    ]);
    assert.equal(replay.status, 1, replay.stderr || replay.stdout);
    assert.equal(JSON.parse((replay.stdout || replay.stderr).trim()).errorCode, "INVALID_RESUME_TOKEN");
  } finally {
    sb.cleanup();
  }
});
