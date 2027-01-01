import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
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
const NN_INFER_BIN = resolve(
  REPO_ROOT,
  "dist/bin",
  process.platform === "win32" ? "nn-infer.exe" : "nn-infer",
);
const BOOTSTRAP_MODEL = resolve(REPO_ROOT, "dist/models/nn-browser-policy.nnbin");
const DRIVER_PATH = resolve(REPO_ROOT, "application/browser-runner/driver.mjs");
const FOUNDRY_ROOT = "/Volumes/Intel/nn-browser-foundry";
const LOOPBACK_ORIGIN = ["http", "://", "localhost"].join("");

function makeSandbox(prefix) {
  const dir = mkdtempSync(join(tmpdir(), `nn-browser-b6-${prefix}-`));
  const dbPath = join(dir, "state.sqlite3");
  const modelPath = join(dir, "policy.nnbin");
  const chipsDir = join(dir, "chips");
  const preloadPath = join(dir, "fetch-fixture-preload.cjs");
  copyFileSync(BOOTSTRAP_MODEL, modelPath);
  mkdirSync(chipsDir, { recursive: true });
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
    chipsDir,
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

function syncBlessedChips(sb) {
  const res = runNnBrowser(sb, [
    "chips",
    "sync",
    "--foundry-dir",
    FOUNDRY_ROOT,
    "--chips-dir",
    sb.chipsDir,
  ]);
  assert.equal(res.status, 0, res.stderr || res.stdout);
  return JSON.parse(res.stdout.trim());
}

/**
 * Overwrite a copy of a v2 FiLM cartridge with all-zero float64 weights so
 * every legal candidate scores exact 0.0 (margin = 0.0 < tau), simulating an
 * unlearned cold-start cartridge while keeping its NNBIN v2 header intact.
 */
function installZeroWeightColdChip(chipsDir, opId) {
  const chipPath = join(chipsDir, `${opId}.nnbin`);
  const buf = Buffer.from(readFileSync(chipPath));
  assert.equal(buf.subarray(0, 8).toString("utf8"), "NNBIN001");
  const formatVer = buf.readUInt32LE(8);
  assert.equal(formatVer, 2);
  const metaLen = buf.readUInt32LE(24);
  const headerTotal = 40 + metaLen;
  assert.equal(buf.length - headerTotal, 12737 * 8, "unexpected NNBIN v2 float64 payload length");
  buf.fill(0, headerTotal);
  writeFileSync(chipPath, buf);
  const calibPath = join(chipsDir, `${opId}.calib.json`);
  if (existsSync(calibPath)) {
    rmSync(calibPath, { force: true });
  }
}

/**
 * Create a deterministic oMLX-compatible (`/v1/chat/completions` choices[0].message.content)
 * Teacher mock script operating strictly on the sanitized pure-viewport IR.
 */
function writeOmlxTeacherScript(dir, logFilePath) {
  const scriptPath = join(dir, "omlx-teacher-mock.mjs");
  writeFileSync(
    scriptPath,
    `import fs from "node:fs";

const raw = fs.readFileSync(0, "utf8");
const logPath = ${JSON.stringify(logFilePath)};
fs.appendFileSync(logPath, raw.trim() + "\\n", "utf8");

const mode = process.env.NN_TEST_TEACHER_MODE || "normal";
if (mode === "malformed") {
  process.stdout.write(JSON.stringify({
    id: "chatcmpl-omlx-malformed",
    object: "chat.completion",
    choices: [{ index: 0, message: { role: "assistant", content: "Click the login box right now!" } }],
  }));
  process.exit(0);
}

const req = JSON.parse(raw);
const ir = req.viewportIr || req;
const legal = Array.isArray(ir.legalCandidates) ? ir.legalCandidates : [];
const goalSummary = ir.goalSummary || {};
const pending = Array.isArray(goalSummary.pendingConditions) ? goalSummary.pendingConditions : [];

if (mode === "hallucinated_elem") {
  const firstIdx = legal.length > 0 ? legal[0].candidateIndex : 0;
  process.stdout.write(JSON.stringify({
    id: "chatcmpl-omlx-hallucinated",
    object: "chat.completion",
    choices: [{
      index: 0,
      message: {
        role: "assistant",
        content: JSON.stringify({
          chosenIndex: firstIdx,
          chosenElemKey: "el-9999",
          op: "MOUSE_CLICK_AT",
          pacingProfile: "careful_form",
        }),
      },
    }],
  }));
  process.exit(0);
}

if (mode === "illegal_index") {
  process.stdout.write(JSON.stringify({
    id: "chatcmpl-omlx-illegal",
    object: "chat.completion",
    choices: [{
      index: 0,
      message: {
        role: "assistant",
        content: JSON.stringify({
          chosenIndex: 999,
          op: "MOUSE_CLICK_AT",
          pacingProfile: "careful_form",
        }),
      },
    }],
  }));
  process.exit(0);
}

const activeRole = goalSummary.activeSlotRole || "";
let chosen = legal[0] || { candidateIndex: 0, elemKey: "", op: "WAIT_VISUAL_SETTLE" };

const typeLegal = legal.find((c) => c.op === "KEY_TYPE_TEXT" && !c.hasValue);
const clickLegal = legal.filter((c) => c.op === "MOUSE_CLICK_AT");

if (typeLegal) {
  chosen = typeLegal;
} else if (clickLegal.length > 0 && activeRole) {
  const match = clickLegal.find((c) => {
    if (c.hasValue) return false;
    const ny = Array.isArray(c.normBox) ? c.normBox[1] : 0.3;
    if (activeRole === "query") {
      return c.inputType === "search" || c.role === "searchbox";
    }
    if (activeRole === "principal") {
      return (c.inputType === "email" || c.inputType === "tel" || c.inputType === "text") && ny < 0.78;
    }
    if (activeRole === "secret_vault_ref") {
      return c.inputType === "password";
    }
    if (activeRole === "rich_content") {
      return c.tag === "textarea";
    }
    return false;
  });
  if (match) chosen = match;
} else if (clickLegal.length > 0 && pending.length > 0) {
  const wantLabel = (pending[0].targetLabelHint || "").toLowerCase();
  if (wantLabel) {
    const btn = clickLegal.find((c) => (c.visibleLabel || "").toLowerCase().includes(wantLabel));
    if (btn) chosen = btn;
  }
}

const payload = {
  chosenIndex: chosen.candidateIndex,
  chosenElemKey: chosen.elemKey || "",
  op: chosen.op || "MOUSE_CLICK_AT",
  pacingProfile: "CarefulForm",
};

process.stdout.write(JSON.stringify({
  id: "chatcmpl-omlx-b6",
  object: "chat.completion",
  model: "qwen2.5-coder-14b-instruct-mlx",
  choices: [{
    index: 0,
    message: {
      role: "assistant",
      content: JSON.stringify(payload),
    },
    finish_reason: "stop",
  }],
}));
`,
    "utf8",
  );
  return scriptPath;
}

function buildUnbound4SlotPortalSpec(kinematicsLogPath, layoutVariant = "v1") {
  if (layoutVariant === "v2_shuffled") {
    // Shuffled DOM order & shifted coordinates for unseen Round-2 generalization test
    return {
      vw: 1280,
      vh: 800,
      kinematicsLogPath,
      nodes: [
        {
          id: "v2-newsletter",
          tag: "input",
          role: "textbox",
          inputType: "email",
          label: "Footer Digest",
          x: 410,
          y: 725,
          w: 290,
          h: 34,
        },
        {
          id: "v2-secret",
          tag: "input",
          role: "textbox",
          inputType: "password",
          containerId: "portal-card-v2",
          label: "Passcode",
          x: 460,
          y: 295,
          w: 330,
          h: 42,
          onTypeEffect: {
            updateNodes: [
              {
                id: "v2-submit",
                onClickEffect: { addTexts: ["Portal V2 Authenticated"] },
              },
            ],
          },
        },
        {
          id: "v2-bio",
          tag: "textarea",
          role: "textbox",
          inputType: "",
          containerId: "portal-card-v2",
          label: "Notes",
          x: 460,
          y: 355,
          w: 330,
          h: 96,
        },
        {
          id: "v2-account",
          tag: "input",
          role: "textbox",
          inputType: "email",
          containerId: "portal-card-v2",
          label: "Member ID",
          x: 460,
          y: 230,
          w: 330,
          h: 42,
          onTypeEffect: {
            updateNodes: [{ id: "v2-submit", enabled: true }],
          },
        },
        {
          id: "v2-search",
          tag: "input",
          role: "searchbox",
          inputType: "search",
          label: "Global Lookup",
          x: 48,
          y: 26,
          w: 270,
          h: 36,
        },
        {
          id: "v2-submit",
          tag: "button",
          surfaceKind: "control",
          containerId: "portal-card-v2",
          label: "Enter Portal",
          enabled: false,
          x: 460,
          y: 475,
          w: 330,
          h: 44,
          onClickEffect: null,
        },
      ],
    };
  }
  return {
    vw: 1280,
    vh: 800,
    kinematicsLogPath,
    nodes: [
      {
        id: "hdr-search",
        tag: "input",
        role: "searchbox",
        inputType: "search",
        label: "Quick Search",
        x: 36,
        y: 22,
        w: 260,
        h: 36,
      },
      {
        id: "main-account",
        tag: "input",
        role: "textbox",
        inputType: "email",
        containerId: "auth-panel",
        label: "Account",
        x: 440,
        y: 215,
        w: 320,
        h: 42,
        onTypeEffect: {
          updateNodes: [{ id: "btn-login", enabled: true }],
        },
      },
      {
        id: "main-secret",
        tag: "input",
        role: "textbox",
        inputType: "password",
        containerId: "auth-panel",
        label: "Password",
        x: 440,
        y: 275,
        w: 320,
        h: 42,
        onTypeEffect: {
          updateNodes: [
            {
              id: "btn-login",
              onClickEffect: { addTexts: ["Portal V1 Authenticated"] },
            },
          ],
        },
      },
      {
        id: "bio-editor",
        tag: "textarea",
        role: "textbox",
        inputType: "",
        containerId: "auth-panel",
        label: "Bio",
        x: 440,
        y: 335,
        w: 320,
        h: 92,
      },
      {
        id: "btn-login",
        tag: "button",
        surfaceKind: "control",
        containerId: "auth-panel",
        label: "Sign In",
        enabled: false,
        x: 440,
        y: 450,
        w: 320,
        h: 44,
        onClickEffect: null,
      },
    ],
  };
}

function walkFilesRecursive(rootDir) {
  const out = [];
  if (!existsSync(rootDir)) return out;
  for (const name of readdirSync(rootDir)) {
    const full = join(rootDir, name);
    const st = statSync(full);
    if (st.isDirectory()) {
      out.push(...walkFilesRecursive(full));
    } else if (st.isFile()) {
      out.push(full);
    }
  }
  return out;
}

test("B6.1 Online oMLX Teacher escalation rescues cold op-slot-bind chip, scrubs all secrets/URLs, and fails closed on hallucinations", () => {
  const sb = makeSandbox("teacher-online-escalation");
  try {
    syncBlessedChips(sb);
    installZeroWeightColdChip(sb.chipsDir, "op-slot-bind");

    const teacherLog = join(sb.dir, "teacher-requests.jsonl");
    const teacherScript = writeOmlxTeacherScript(sb.dir, teacherLog);

    const kinColdFail = join(sb.dir, "kin-cold-no-teacher.jsonl");
    const kinRescued = join(sb.dir, "kin-teacher-rescued.jsonl");
    const urlColdFail = writeViewportFixture(
      sb.dir,
      "portal-cold-fail",
      buildUnbound4SlotPortalSpec(kinColdFail, "v1"),
    );
    const urlRescued = writeViewportFixture(
      sb.dir,
      "portal-rescued",
      buildUnbound4SlotPortalSpec(kinRescued, "v1"),
    );

    const privateEmail = "ops_b6_private_identity@nnanything.dev";
    const vaultHandle = "vault://b6/ultra_login_pwd";
    const plainSecret = "B6#UltraVaultSecret991!";
    const loginGoal = (url) => ({
      profileId: "scoped-b6-login",
      sourceFamily: "browser:b6_portal_online",
      url,
      maxSteps: 8,
      conditions: [
        {
          id: "c_acct",
          kind: "fill_slot",
          slotName: "unbound_u",
          slotRole: "principal",
          expectedValue: privateEmail,
        },
        {
          id: "c_pwd",
          kind: "fill_slot",
          slotName: "unbound_p",
          slotRole: "secret_vault_ref",
          expectedValue: vaultHandle,
        },
        {
          id: "c_go",
          kind: "click_target",
          slotRole: "commit_trigger",
          expectedValue: "Sign In",
        },
        {
          id: "c_ok",
          kind: "reach_text",
          expectedValue: "Portal V1 Authenticated",
        },
      ],
    });

    // 1. Invalid --teacher-tau must fail closed preflight before episode creation
    const badTau = runNnBrowser(sb, [
      "run",
      "--goal",
      JSON.stringify(loginGoal(urlColdFail)),
      "--db-path",
      sb.dbPath,
      "--chips-dir",
      sb.chipsDir,
      "--teacher-cmd",
      teacherScript,
      "--teacher-tau",
      "1.5",
    ]);
    assert.equal(badTau.status, 1, badTau.stderr || badTau.stdout);
    assert.equal(
      JSON.parse((badTau.stdout || badTau.stderr).trim()).errorCode,
      "INVALID_TEACHER_CONFIG",
    );

    // 2. Cold zero-weight op-slot-bind WITHOUT Teacher fails (tie-breaks blindly to hdr-search instead of main-account/main-secret)
    const coldNoTeacher = runNnBrowser(
      sb,
      [
        "run",
        "--goal",
        JSON.stringify(loginGoal(urlColdFail)),
        "--db-path",
        sb.dbPath,
        "--chips-dir",
        sb.chipsDir,
      ],
      { NN_BROWSER_VAULT_JSON: JSON.stringify({ [vaultHandle]: plainSecret }) },
    );
    const coldBody = JSON.parse(coldNoTeacher.stdout.trim());
    assert.notEqual(coldBody.status, "Achieved", "zero-weight cold chip without Teacher must not solve multi-slot unbound login");
    assert.equal(coldBody.teacherCalls, 0);

    // 3. Same cold zero-weight op-slot-bind WITH oMLX Teacher rescues to Achieved
    const rescued = runNnBrowser(
      sb,
      [
        "run",
        "--goal",
        JSON.stringify(loginGoal(urlRescued)),
        "--db-path",
        sb.dbPath,
        "--chips-dir",
        sb.chipsDir,
        "--teacher-cmd",
        teacherScript,
        "--teacher-tau",
        "0.25",
      ],
      { NN_BROWSER_VAULT_JSON: JSON.stringify({ [vaultHandle]: plainSecret }) },
    );
    assert.equal(rescued.status, 0, rescued.stderr || rescued.stdout);
    const rescuedBody = JSON.parse(rescued.stdout.trim());
    assert.equal(rescuedBody.status, "Achieved");
    assert.equal(rescuedBody.teacherCalls >= 2, true);
    assert.equal(rescuedBody.teacherAcceptedCount >= 2, true);
    assert.equal(
      rescuedBody.steps.some(
        (s) => s.scoringChip === "op-slot-bind" && s.teacherEscalated === true && s.teacherAccepted === true,
      ),
      true,
    );

    const kinRows = readFileSync(kinRescued, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    const typedNodes = kinRows.filter((r) => r.op === "KEY_TYPE_TEXT").map((r) => r.nodeId);
    assert.deepEqual(typedNodes, ["main-account", "main-secret"]);

    // 4. Audit EVERY Teacher request payload: zero secrets, zero vault:// handles, zero emails, zero URLs
    const rawTeacherLog = readFileSync(teacherLog, "utf8");
    assert.equal(rawTeacherLog.includes(plainSecret), false, "plaintext secret leaked to Teacher!");
    assert.equal(rawTeacherLog.includes(vaultHandle), false, "vault:// handle leaked to Teacher!");
    assert.equal(rawTeacherLog.includes(privateEmail), false, "fill_slot email value leaked to Teacher!");
    assert.equal(rawTeacherLog.includes("localhost"), false, "page URL host leaked to Teacher!");
    assert.equal(rawTeacherLog.includes("http://"), false, "page URL scheme leaked to Teacher!");
    const reqLines = rawTeacherLog.trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(reqLines.length >= 2, true);
    assert.equal(
      (reqLines[0].viewportIr || reqLines[0]).schema,
      "nnanything.nn-browser.teacher-viewport-ir.v1",
    );

    // 5. Fail-closed verification across 3 adversarial / hallucinated Teacher outputs
    for (const advMode of ["hallucinated_elem", "illegal_index", "malformed"]) {
      const advUrl = writeViewportFixture(
        sb.dir,
        `portal-adv-${advMode}`,
        buildUnbound4SlotPortalSpec(join(sb.dir, `kin-adv-${advMode}.jsonl`), "v1"),
      );
      const advRes = runNnBrowser(
        sb,
        [
          "run",
          "--goal",
          JSON.stringify({
            profileId: `scoped-b6-${advMode}`,
            sourceFamily: `browser:b6_adv_${advMode}`,
            url: advUrl,
            maxSteps: 4,
            conditions: [
              {
                id: "c_acct",
                kind: "fill_slot",
                slotName: "unbound_u",
                slotRole: "principal",
                expectedValue: privateEmail,
              },
              {
                id: "c_ok",
                kind: "reach_text",
                expectedValue: "Never Reached Without Password",
              },
            ],
          }),
          "--db-path",
          sb.dbPath,
          "--chips-dir",
          sb.chipsDir,
          "--teacher-cmd",
          teacherScript,
          "--teacher-tau",
          "0.25",
        ],
        { NN_TEST_TEACHER_MODE: advMode },
      );
      const advBody = JSON.parse(advRes.stdout.trim());
      assert.notEqual(advBody.status, "Achieved", `adversarial mode ${advMode} must preserve false_achieved == 0`);
      assert.equal(advBody.teacherCalls >= 1, true, `expected Teacher call in ${advMode}`);
      assert.equal(advBody.teacherAcceptedCount, 0, `adversarial Teacher output (${advMode}) must be 100% rejected`);
      assert.equal(
        advBody.steps.some((s) => s.teacherEscalated === true && s.teacherAccepted === false),
        true,
      );
    }
  } finally {
    sb.cleanup();
  }
});

test("B6.2 Dual-Gate Teacher harvest rejects CAPTCHA-tainted Teacher runs and foundry amplify multiplies single viewport into >= 4 Goal-Flip groups", () => {
  const sb = makeSandbox("dual-gate-and-amplify");
  try {
    syncBlessedChips(sb);
    installZeroWeightColdChip(sb.chipsDir, "op-slot-bind");

    const teacherLog = join(sb.dir, "teacher-b62.jsonl");
    const teacherScript = writeOmlxTeacherScript(sb.dir, teacherLog);
    const tmpFoundry = join(sb.dir, "amplify-foundry");

    const portalUrl = writeViewportFixture(
      sb.dir,
      "portal-4slot-amp",
      buildUnbound4SlotPortalSpec(join(sb.dir, "kin-amp.jsonl"), "v1"),
    );

    // Episode 1: Clean Teacher-rescued unbound query episode on 4-slot page
    const cleanRes = runNnBrowser(sb, [
      "run",
      "--run-id",
      "run-b6-clean-teacher",
      "--goal",
      JSON.stringify({
        profileId: "scoped-b6-amp",
        sourceFamily: "browser:b6_amplify_portal",
        url: portalUrl,
        maxSteps: 6,
        conditions: [
          {
            id: "c_u",
            kind: "fill_slot",
            slotName: "unbound_u",
            slotRole: "principal",
            expectedValue: "amp_secret_user@nnanything.dev",
          },
        ],
      }),
      "--db-path",
      sb.dbPath,
      "--chips-dir",
      sb.chipsDir,
      "--teacher-cmd",
      teacherScript,
      "--teacher-tau",
      "0.25",
    ]);
    assert.equal(cleanRes.status, 0, cleanRes.stderr || cleanRes.stdout);
    const cleanBody = JSON.parse(cleanRes.stdout.trim());
    assert.equal(cleanBody.status, "Achieved");
    assert.equal(cleanBody.teacherAcceptedCount >= 1, true);

    // Episode 2: CAPTCHA-tainted episode with Teacher active -> MUST be rejected by ZeroRiskSurvival
    const captchaUrl = writeViewportFixture(sb.dir, "portal-captcha-tainted", {
      vw: 1280,
      vh: 800,
      nodes: [
        {
          id: "cap",
          tag: "div",
          surfaceKind: "auth",
          label: "CAPTCHA Security Challenge",
          x: 340,
          y: 180,
          w: 440,
          h: 70,
        },
        {
          id: "in-a",
          tag: "input",
          role: "searchbox",
          inputType: "search",
          label: "Search",
          x: 40,
          y: 24,
          w: 240,
          h: 36,
        },
        {
          id: "in-b",
          tag: "input",
          role: "textbox",
          inputType: "email",
          label: "Email",
          x: 420,
          y: 300,
          w: 300,
          h: 40,
        },
      ],
    });
    const capRes = runNnBrowser(sb, [
      "run",
      "--run-id",
      "run-b6-captcha-teacher",
      "--goal",
      JSON.stringify({
        profileId: "scoped-b6-cap",
        sourceFamily: "browser:b6_captcha_portal",
        url: captchaUrl,
        conditions: [
          {
            id: "c_q",
            kind: "fill_slot",
            slotName: "unbound_q",
            slotRole: "query",
            expectedValue: "tainted query",
          },
        ],
      }),
      "--db-path",
      sb.dbPath,
      "--chips-dir",
      sb.chipsDir,
      "--teacher-cmd",
      teacherScript,
    ]);
    assert.equal(capRes.status, 3, capRes.stdout);

    // Harvest Dual-Gate steps
    const harv = runNnBrowser(sb, [
      "foundry",
      "harvest",
      "--db-path",
      sb.dbPath,
      "--foundry-dir",
      tmpFoundry,
    ]);
    assert.equal(harv.status, 0, harv.stderr || harv.stdout);
    const harvBody = JSON.parse(harv.stdout.trim());
    assert.equal(harvBody.ok, true);
    assert.equal(harvBody.positiveStepsWritten >= 1, true);
    assert.equal(harvBody.riskTaintedRejected >= 1, true);

    // Run Counterfactual Goal-Flip Amplifier
    const amp = runNnBrowser(sb, [
      "foundry",
      "amplify",
      "--foundry-dir",
      tmpFoundry,
    ]);
    assert.equal(amp.status, 0, amp.stderr || amp.stdout);
    const ampBody = JSON.parse(amp.stdout.trim());
    assert.equal(ampBody.ok, true);
    assert.equal(ampBody.positiveShardsUsed >= 1, true);
    assert.equal(
      ampBody.amplifiedGroupsWritten >= 4,
      true,
      `expected >= 4 counterfactual Goal-Flip groups from 4-slot DOM, got ${JSON.stringify(ampBody)}`,
    );
    assert.equal(ampBody.amplificationFactor >= 3.0, true);

    const ampFile = join(
      tmpFoundry,
      "operators/op-slot-bind/02_daily_shards/amplified_counterfactual.jsonl",
    );
    assert.equal(existsSync(ampFile), true);
    const rawAmp = readFileSync(ampFile, "utf8");
    assert.equal(rawAmp.includes("amp_secret_user@nnanything.dev"), false);
    assert.equal(rawAmp.includes("run-b6-captcha-teacher"), false);
    assert.equal(rawAmp.includes("localhost"), false);

    const groups = rawAmp
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    assert.equal(groups.length >= 4, true);
    const distinctAllowedTargets = new Set();
    for (const g of groups) {
      assert.equal(Array.isArray(g.g) && g.g.length === 16, true);
      assert.equal(Array.isArray(g.candidates) && g.candidates.length >= 4, true);
      const winners = g.candidates.filter((c) => c.allowed === true);
      assert.equal(winners.length, 1);
      assert.equal(winners[0].x.length, 64);
      distinctAllowedTargets.add(winners[0].candidate_ref);
    }
    assert.equal(
      distinctAllowedTargets.size >= 4,
      true,
      `expected 4 distinct winning slot elements across counterfactual Goal-Flips, got ${[...distinctAllowedTargets].join(",")}`,
    );
  } finally {
    sb.cleanup();
  }
});

test("B6.3 Closed-loop autonomous evolution: Cold Chip + Teacher Rescue -> foundry evolve (5-Gate CAS) -> Round 2 Unseen Sibling Goal-Flips with 0 Teacher calls", () => {
  const sb = makeSandbox("closed-loop-evolution");
  try {
    syncBlessedChips(sb);
    // Replace op-slot-bind with a zero-weight cold NNBIN v2 cartridge (margin == 0.0 < tau 0.25)
    installZeroWeightColdChip(sb.chipsDir, "op-slot-bind");

    const teacherLog = join(sb.dir, "teacher-evolve.jsonl");
    const teacherScript = writeOmlxTeacherScript(sb.dir, teacherLog);

    // Prepare an isolated foundry containing op-slot-bind's bedrock releases + manifest
    const tmpFoundry = join(sb.dir, "evolve-foundry");
    for (const otherOp of ["op-trigger-actuate", "op-card-disambig", "op-stack-and-phase"]) {
      const sRel = join(FOUNDRY_ROOT, "operators", otherOp, "releases");
      const dRel = join(tmpFoundry, "operators", otherOp, "releases");
      mkdirSync(dRel, { recursive: true });
      copyFileSync(join(sRel, `${otherOp}.blessed.nnbin`), join(dRel, `${otherOp}.blessed.nnbin`));
      copyFileSync(join(sRel, "receipt_evaluator.json"), join(dRel, "receipt_evaluator.json"));
    }
    const srcOpDir = join(FOUNDRY_ROOT, "operators/op-slot-bind");
    const dstOpDir = join(tmpFoundry, "operators/op-slot-bind");
    mkdirSync(join(dstOpDir, "releases"), { recursive: true });
    copyFileSync(join(srcOpDir, "manifest.json"), join(dstOpDir, "manifest.json"));
    copyFileSync(
      join(srcOpDir, "releases/op-slot-bind-v1-trunk.nnbin"),
      join(dstOpDir, "releases/op-slot-bind-v1-trunk.nnbin"),
    );
    copyFileSync(
      join(srcOpDir, "releases/request_trainer.json"),
      join(dstOpDir, "releases/request_trainer.json"),
    );

    // Round 1: Cold op-slot-bind chip encounters Portal V1 -> escalates to oMLX Teacher & succeeds
    const r1Kin = join(sb.dir, "r1-kin.jsonl");
    const r1Url = writeViewportFixture(
      sb.dir,
      "portal-round1",
      buildUnbound4SlotPortalSpec(r1Kin, "v1"),
    );
    const vaultHandle = "vault://b6/evolve_pwd";
    const plainSecret = "Evolve#Vault2027!";
    const r1Res = runNnBrowser(
      sb,
      [
        "run",
        "--run-id",
        "run-b6-round1-rescue",
        "--goal",
        JSON.stringify({
          profileId: "scoped-b6-evolve",
          sourceFamily: "browser:b6_novel_portal_train",
          url: r1Url,
          maxSteps: 10,
          conditions: [
            {
              id: "c_u",
              kind: "fill_slot",
              slotName: "unbound_u",
              slotRole: "principal",
              expectedValue: "evolve_member@nnanything.dev",
            },
            {
              id: "c_p",
              kind: "fill_slot",
              slotName: "unbound_p",
              slotRole: "secret_vault_ref",
              expectedValue: vaultHandle,
            },
            {
              id: "c_go",
              kind: "click_target",
              slotRole: "commit_trigger",
              expectedValue: "Sign In",
            },
            {
              id: "c_ok",
              kind: "reach_text",
              expectedValue: "Portal V1 Authenticated",
            },
          ],
        }),
        "--db-path",
        sb.dbPath,
        "--chips-dir",
        sb.chipsDir,
        "--teacher-cmd",
        teacherScript,
        "--teacher-tau",
        "0.25",
      ],
      { NN_BROWSER_VAULT_JSON: JSON.stringify({ [vaultHandle]: plainSecret }) },
    );
    assert.equal(r1Res.status, 0, r1Res.stderr || r1Res.stdout);
    const r1Body = JSON.parse(r1Res.stdout.trim());
    assert.equal(r1Body.status, "Achieved");
    const r1SlotTeacherCalls = r1Body.steps.filter(
      (s) => s.scoringChip === "op-slot-bind" && s.teacherEscalated === true,
    ).length;
    assert.equal(r1SlotTeacherCalls >= 2, true, "Round 1 cold op-slot-bind must escalate to Teacher");

    // Also inject a synthetic holdout-leaking episode (using a protected verification partition_family from bedrock)
    // to prove evolve_foundry_operators filters leaked source families out of training!
    const bedrockReq = JSON.parse(
      readFileSync(join(dstOpDir, "releases/request_trainer.json"), "utf8"),
    );
    const protectedFam = bedrockReq.groups.find((g) => g.partition === "verification")?.partition_family;
    assert.ok(protectedFam, "expected protected verification partition_family in bedrock");
    const leakRes = runNnBrowser(sb, [
      "run",
      "--run-id",
      "run-b6-holdout-leak-attempt",
      "--goal",
      JSON.stringify({
        profileId: "scoped-b6-leak",
        sourceFamily: protectedFam,
        url: r1Url,
        maxSteps: 4,
        conditions: [
          {
            id: "c_q",
            kind: "fill_slot",
            slotName: "unbound_q",
            slotRole: "query",
            expectedValue: "leak check",
          },
        ],
      }),
      "--db-path",
      sb.dbPath,
      "--chips-dir",
      sb.chipsDir,
      "--teacher-cmd",
      teacherScript,
      "--teacher-tau",
      "0.25",
    ]);
    assert.equal(leakRes.status, 0, leakRes.stderr || leakRes.stdout);

    // Execute full closed-loop evolution: harvest -> amplify -> native Rust nn-infer trainer/calibrator/evaluator -> 5-Gate CAS sync
    const evRes = runNnBrowser(sb, [
      "foundry",
      "evolve",
      "--db-path",
      sb.dbPath,
      "--foundry-dir",
      tmpFoundry,
      "--chips-dir",
      sb.chipsDir,
      "--nn-infer-bin",
      NN_INFER_BIN,
      "--operator",
      "op-slot-bind",
    ]);
    assert.equal(evRes.status, 0, evRes.stderr || evRes.stdout);
    const evBody = JSON.parse(evRes.stdout.trim());
    assert.equal(evBody.ok, true, JSON.stringify(evBody));
    assert.equal(evBody.promotedCount, 1);
    const opRep = evBody.operators.find((o) => o.operatorId === "op-slot-bind");
    assert.ok(opRep);
    assert.equal(opRep.promoted, true);
    assert.equal(opRep.allowed5Gates, true);
    assert.equal(opRep.regressions, 0);
    assert.equal(opRep.eceAfter <= 0.15, true);
    assert.equal(opRep.liveAmplifiedGroupsMerged >= 4, true);
    assert.equal(
      opRep.leakedFamiliesFiltered >= 4,
      true,
      `expected holdout partition_family (${protectedFam}) filtered from training, got ${JSON.stringify(opRep)}`,
    );
    assert.equal(existsSync(join(sb.chipsDir, "op-slot-bind.calib.json")), true);

    // Round 2: UNSEEN Shuffled Sibling Page (Portal V2) with Teacher STILL enabled (--teacher-tau 0.25)!
    // Evolved op-slot-bind FiLM chip must solve BOTH counterfactual Goal-Flips with 0 op-slot-bind Teacher calls!
    const r2KinQuery = join(sb.dir, "r2-kin-query.jsonl");
    const r2KinLogin = join(sb.dir, "r2-kin-login.jsonl");
    const r2UrlQuery = writeViewportFixture(
      sb.dir,
      "portal-round2-v2-query",
      buildUnbound4SlotPortalSpec(r2KinQuery, "v2_shuffled"),
    );
    const r2UrlLogin = writeViewportFixture(
      sb.dir,
      "portal-round2-v2-login",
      buildUnbound4SlotPortalSpec(r2KinLogin, "v2_shuffled"),
    );

    // Round 2 Goal-Flip A: slotRole = "query" on shuffled Portal V2
    const r2Query = runNnBrowser(sb, [
      "run",
      "--run-id",
      "run-b6-round2-query",
      "--goal",
      JSON.stringify({
        profileId: "scoped-b6-r2-q",
        sourceFamily: "browser:b6_portal_v2_unseen_q",
        url: r2UrlQuery,
        maxSteps: 6,
        conditions: [
          {
            id: "c_q",
            kind: "fill_slot",
            slotName: "unbound_q",
            slotRole: "query",
            expectedValue: "autonomous film query",
          },
        ],
      }),
      "--db-path",
      sb.dbPath,
      "--chips-dir",
      sb.chipsDir,
      "--teacher-cmd",
      teacherScript,
      "--teacher-tau",
      "0.25",
    ]);
    assert.equal(r2Query.status, 0, r2Query.stderr || r2Query.stdout);
    const r2QueryBody = JSON.parse(r2Query.stdout.trim());
    assert.equal(r2QueryBody.status, "Achieved");
    const r2QuerySlotEscalations = r2QueryBody.steps.filter(
      (s) => s.scoringChip === "op-slot-bind" && s.teacherEscalated === true,
    ).length;
    assert.equal(
      r2QuerySlotEscalations,
      0,
      `expected Teacher Retirement (0 op-slot-bind escalations) after evolution, got steps=${JSON.stringify(r2QueryBody.steps)}`,
    );
    const r2QueryTyped = readFileSync(r2KinQuery, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l))
      .filter((e) => e.op === "KEY_TYPE_TEXT")
      .map((e) => e.nodeId);
    assert.deepEqual(r2QueryTyped, ["v2-search"]);

    // Round 2 Goal-Flip B: slotRole = "principal" + "secret_vault_ref" + "commit_trigger" on identical shuffled Portal V2
    const r2Login = runNnBrowser(
      sb,
      [
        "run",
        "--run-id",
        "run-b6-round2-login",
        "--goal",
        JSON.stringify({
          profileId: "scoped-b6-r2-login",
          sourceFamily: "browser:b6_portal_v2_unseen_login",
          url: r2UrlLogin,
          maxSteps: 10,
          conditions: [
            {
              id: "c_u",
              kind: "fill_slot",
              slotName: "unbound_u",
              slotRole: "principal",
              expectedValue: "evolve_member@nnanything.dev",
            },
            {
              id: "c_p",
              kind: "fill_slot",
              slotName: "unbound_p",
              slotRole: "secret_vault_ref",
              expectedValue: vaultHandle,
            },
            {
              id: "c_go",
              kind: "click_target",
              slotRole: "commit_trigger",
              expectedValue: "Enter Portal",
            },
            {
              id: "c_ok",
              kind: "reach_text",
              expectedValue: "Portal V2 Authenticated",
            },
          ],
        }),
        "--db-path",
        sb.dbPath,
        "--chips-dir",
        sb.chipsDir,
        "--teacher-cmd",
        teacherScript,
        "--teacher-tau",
        "0.25",
      ],
      { NN_BROWSER_VAULT_JSON: JSON.stringify({ [vaultHandle]: plainSecret }) },
    );
    assert.equal(r2Login.status, 0, r2Login.stderr || r2Login.stdout);
    const r2LoginBody = JSON.parse(r2Login.stdout.trim());
    assert.equal(r2LoginBody.status, "Achieved");
    const r2LoginSlotEscalations = r2LoginBody.steps.filter(
      (s) => s.scoringChip === "op-slot-bind" && s.teacherEscalated === true,
    ).length;
    assert.equal(
      r2LoginSlotEscalations,
      0,
      `expected Teacher Retirement (0 op-slot-bind escalations) on Round 2 login Goal-Flip, got steps=${JSON.stringify(r2LoginBody.steps)}`,
    );
    const r2LoginTyped = readFileSync(r2KinLogin, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l))
      .filter((e) => e.op === "KEY_TYPE_TEXT")
      .map((e) => e.nodeId);
    assert.deepEqual(r2LoginTyped, ["v2-account", "v2-secret"]);

    // Final audit of temp foundry files: zero secrets or vault handles anywhere
    for (const f of walkFilesRecursive(tmpFoundry)) {
      if (f.endsWith(".nnbin")) continue;
      const txt = readFileSync(f, "utf8");
      assert.equal(txt.includes(plainSecret), false, `secret leaked in ${f}`);
      assert.equal(txt.includes(vaultHandle), false, `vault handle leaked in ${f}`);
      assert.equal(txt.includes("evolve_member@nnanything.dev"), false, `email leaked in ${f}`);
    }
  } finally {
    sb.cleanup();
  }
});

test("B6.4 Full B1-B6 architectural red-lines: 12 BrowserOps, 56-row v1 behavior-report, 100-round permutation invariance, and frozen files untouched", () => {
  const sb = makeSandbox("full-redline-audit");
  try {
    syncBlessedChips(sb);

    const stRes = runNnBrowser(sb, ["chips", "status", "--chips-dir", sb.chipsDir]);
    assert.equal(stRes.status, 0, stRes.stderr || stRes.stdout);
    const stBody = JSON.parse(stRes.stdout.trim());
    assert.equal(stBody.installedCount, 4);
    for (const c of stBody.chips) {
      assert.equal(c.installed, true);
      assert.equal(c.formatVersion, 2);
      assert.equal(typeof c.temperature === "number" && c.temperature > 0, true);
    }

    const permRes = runNnBrowser(sb, [
      "chips",
      "permute-check",
      "--chips-dir",
      sb.chipsDir,
      "--rounds",
      "100",
    ]);
    assert.equal(permRes.status, 0, permRes.stderr || permRes.stdout);
    const permBody = JSON.parse(permRes.stdout.trim());
    assert.equal(permBody.ok, true);
    assert.equal(permBody.maxAbsLogitDiff, 0);

    const tbl = runNnBrowser(sb, [
      "table",
      "status",
      "--db-path",
      sb.dbPath,
      "--model-path",
      sb.modelPath,
    ]);
    assert.equal(tbl.status, 0, tbl.stderr || tbl.stdout);
    assert.equal(JSON.parse(tbl.stdout.trim()).operators, 12);

    const beh = runNnBrowser(sb, ["behavior-report", "--model-path", sb.modelPath]);
    assert.equal(beh.status, 0, beh.stderr || beh.stdout);
    assert.equal(JSON.parse(beh.stdout.trim()).rows.length, 56);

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
    assert.equal(verifBody.encoderVersion, "nnanything.browser.single-table-policy.encoder.v1");
    assert.equal(verifBody.featureDim, 64);
    assert.equal(verifBody.collisionCount, 0);

    // Personal browser profiles must remain hard-refused with RC=4 even when Teacher flags are provided
    for (const forbidden of ["Default", "Profile 1", "Personal", "System", "User"]) {
      const ref = runNnBrowser(sb, [
        "run",
        "--goal",
        JSON.stringify({
          profileId: forbidden,
          sourceFamily: "browser:b6_profile_audit",
          url: `${LOOPBACK_ORIGIN}/nonexistent.html`,
          conditions: [{ id: "c1", kind: "reach_text", expectedValue: "x" }],
        }),
        "--db-path",
        sb.dbPath,
        "--chips-dir",
        sb.chipsDir,
      ]);
      assert.equal(ref.status, 4, `personal profile ${forbidden} must be hard-refused with RC=4`);
    }

    const diffFrozen = spawnSync(
      "git",
      ["diff", "--", "application/browser-runner/search-routes.mjs", "scripts/native/browser_chips.rs"],
      { cwd: REPO_ROOT, encoding: "utf8" },
    );
    assert.equal(diffFrozen.status, 0);
    assert.equal(diffFrozen.stdout.trim(), "");
  } finally {
    sb.cleanup();
  }
});
