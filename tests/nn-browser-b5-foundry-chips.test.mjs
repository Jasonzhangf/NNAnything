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
const BOOTSTRAP_MODEL = resolve(REPO_ROOT, "dist/models/nn-browser-policy.nnbin");
const DRIVER_PATH = resolve(REPO_ROOT, "application/browser-runner/driver.mjs");
const FOUNDRY_ROOT = "/Volumes/Intel/nn-browser-foundry";
const COMPARISON_REPORT_PATH = join(
  FOUNDRY_ROOT,
  "experiments/comparative_benchmark_20270101/comparison_report.json",
);
const LOOPBACK_ORIGIN = ["http", "://", "localhost"].join("");

const EXPECTED_CHIPS = [
  "op-slot-bind",
  "op-trigger-actuate",
  "op-card-disambig",
  "op-stack-and-phase",
];

function makeSandbox(prefix) {
  const dir = mkdtempSync(join(tmpdir(), `nn-browser-b5-${prefix}-`));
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
  const body = JSON.parse(res.stdout.trim());
  assert.equal(body.ok, true);
  assert.equal(body.syncedCount, 4);
  assert.deepEqual(body.missingBlessed, []);
  return body;
}

function runGoalWithChips(sb, goalObj, extraEnv = {}, extraArgs = []) {
  return runNnBrowser(
    sb,
    [
      "run",
      "--goal",
      JSON.stringify(goalObj),
      "--db-path",
      sb.dbPath,
      "--chips-dir",
      sb.chipsDir,
      ...extraArgs,
    ],
    extraEnv,
  );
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

test("B5.1 Foundry 4-chip 5-Gate artifacts, chips sync/status, and fail-closed cartridge governance", () => {
  const sb = makeSandbox("cartridge-governance");
  try {
    // 1. Verify external foundry 5-Arm comparison report & 5-Gate blessing artifacts
    assert.equal(existsSync(COMPARISON_REPORT_PATH), true, "expected foundry comparison_report.json");
    const comp = JSON.parse(readFileSync(COMPARISON_REPORT_PATH, "utf8"));
    assert.equal(comp.experiment_id, "nnbrowser-4chip-coldstart-and-5arm-comparison-20270101");
    assert.equal(comp.encoder_version, "nnanything.browser.modular-film.encoder.v2");
    for (const opId of EXPECTED_CHIPS) {
      const m = comp.per_operator_modular_foundry_results[opId];
      assert.ok(m, `missing foundry metrics for ${opId}`);
      assert.equal(m.allowed_5_gates, true, `${opId} must pass all 5 native Rust train-entry gates`);
      assert.equal(m.ece_after <= 0.05, true, `${opId} post-calibration ECE must be <= 0.05`);
      assert.equal(m.regressions, 0, `${opId} must have 0 holdout regressions`);
      assert.equal(m.v2_film_top1, 24);
      assert.equal(m.holdout_total, 24);
      assert.equal(m.goal_flip_reversed, "8/8");
      assert.equal(m.perm_invariance, "100/100");
    }
    const armD = comp.five_arm_comparison_summary.Arm_D_Modular_Foundry_v2_FiLM_4Chips;
    const armC2 = comp.five_arm_comparison_summary.Arm_C2_Monolithic_Sequential_Continual_v2_FiLM;
    assert.ok(armD && armC2);
    assert.equal(armD.holdout_top1, "96/96 (100.0%)");
    assert.equal(armD.goal_flip_pairs_reversed, "32/32 (100.0%)");
    assert.equal(armD.cross_operator_regressions, 0);
    assert.equal(armC2.cross_operator_regressions > 0, true, "sequential monolithic control must exhibit cross-op forgetting");

    // 2. Sync blessed cartridges into isolated chipsDir & inspect headers
    syncBlessedChips(sb);
    const stRes = runNnBrowser(sb, ["chips", "status", "--chips-dir", sb.chipsDir]);
    assert.equal(stRes.status, 0, stRes.stderr || stRes.stdout);
    const stBody = JSON.parse(stRes.stdout.trim());
    assert.equal(stBody.ok, true);
    assert.equal(stBody.installedCount, 4);
    assert.equal(stBody.registeredOperators, 4);
    for (const row of stBody.chips) {
      assert.equal(row.installed, true);
      assert.equal(row.formatVersion, 2);
      assert.equal(row.condDim, 16);
      assert.equal(row.filmFlags, 3);
      assert.equal(row.encoderVersion, "nnanything.browser.modular-film.encoder.v2");
      assert.equal(row.bytes > 100_000 && row.bytes < 110_000, true);
    }

    // 3. Fail-closed refusal on unblessed evaluator receipt (allowed: false)
    const rogueFoundry = join(sb.dir, "rogue-foundry");
    const rogueOut = join(sb.dir, "rogue-chips");
    for (const opId of EXPECTED_CHIPS) {
      const srcRel = join(FOUNDRY_ROOT, "operators", opId, "releases");
      const dstRel = join(rogueFoundry, "operators", opId, "releases");
      mkdirSync(dstRel, { recursive: true });
      cpSync(srcRel, dstRel, { recursive: true });
    }
    const tamperedReceiptPath = join(
      rogueFoundry,
      "operators/op-slot-bind/releases/receipt_evaluator.json",
    );
    const tamperedReceipt = JSON.parse(readFileSync(tamperedReceiptPath, "utf8"));
    tamperedReceipt.allowed = false;
    writeFileSync(tamperedReceiptPath, JSON.stringify(tamperedReceipt, null, 2), "utf8");

    const refuseUnblessed = runNnBrowser(sb, [
      "chips",
      "sync",
      "--foundry-dir",
      rogueFoundry,
      "--chips-dir",
      rogueOut,
    ]);
    assert.equal(refuseUnblessed.status, 2, refuseUnblessed.stdout);
    assert.match(
      JSON.parse(refuseUnblessed.stdout.trim()).message,
      /UNBLESSED_CARTRIDGE_REFUSED \(op-slot-bind\)/,
    );

    // 4. Fail-closed refusal when a v1 model or wrong operator identity is placed in chipsDir
    const v1TamperedDir = join(sb.dir, "tampered-v1-chips");
    cpSync(sb.chipsDir, v1TamperedDir, { recursive: true });
    copyFileSync(BOOTSTRAP_MODEL, join(v1TamperedDir, "op-slot-bind.nnbin"));
    const v1Check = runNnBrowser(sb, ["chips", "status", "--chips-dir", v1TamperedDir]);
    assert.equal(v1Check.status, 2, v1Check.stdout);
    assert.match(
      JSON.parse(v1Check.stdout.trim()).message,
      /CHIP_FORMAT_UNSUPPORTED \(op-slot-bind\)/,
    );

    const idTamperedDir = join(sb.dir, "tampered-id-chips");
    cpSync(sb.chipsDir, idTamperedDir, { recursive: true });
    copyFileSync(
      join(sb.chipsDir, "op-card-disambig.nnbin"),
      join(idTamperedDir, "op-slot-bind.nnbin"),
    );
    const idCheck = runNnBrowser(sb, ["chips", "status", "--chips-dir", idTamperedDir]);
    assert.equal(idCheck.status, 2, idCheck.stdout);
    assert.match(
      JSON.parse(idCheck.stdout.trim()).message,
      /CHIP_IDENTITY_MISMATCH/,
    );
  } finally {
    sb.cleanup();
  }
});

test("B5.2 100-round permutation invariance (0.000e0 ULP) and live E2E counterfactual Goal-Flips across all 4 NNBIN v2 FiLM chips", () => {
  const sb = makeSandbox("permute-and-live-flips");
  try {
    syncBlessedChips(sb);

    // 1. Native Rust 100-round Fisher-Yates permutation invariance & tensor Goal-Flip audit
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
    assert.equal(permBody.checkedChips, 4);
    assert.equal(permBody.roundsPerChip, 100);
    assert.equal(permBody.maxAbsLogitDiff, 0);
    for (const r of permBody.results) {
      assert.equal(r.passedRounds, 100, `${r.operatorId} failed permutation invariance`);
      assert.equal(r.maxAbsLogitDiff, 0, `${r.operatorId} had non-zero logit drift`);
      assert.equal(r.goalFlipVerified, true, `${r.operatorId} failed counterfactual Goal-Flip`);
      assert.notEqual(r.winnerGoalA, r.winnerGoalB);
    }

    // 2. Live E2E Counterfactual Goal-Flip #1: op-slot-bind on an identical 4-input unbound DOM (0 slotName attributes!)
    const slotKinA = join(sb.dir, "slot-flip-query.jsonl");
    const slotKinB = join(sb.dir, "slot-flip-login.jsonl");
    const buildUnboundMultiInputSpec = (kinematicsLogPath) => ({
      vw: 1280,
      vh: 800,
      kinematicsLogPath,
      nodes: [
        {
          id: "hdr-search",
          tag: "input",
          role: "searchbox",
          inputType: "search",
          label: "Search",
          x: 40,
          y: 24,
          w: 260,
          h: 36,
        },
        {
          id: "main-account",
          tag: "input",
          role: "textbox",
          inputType: "email",
          containerId: "auth-box",
          label: "Account",
          x: 440,
          y: 220,
          w: 320,
          h: 42,
        },
        {
          id: "main-secret",
          tag: "input",
          role: "textbox",
          inputType: "password",
          containerId: "auth-box",
          label: "Secret",
          x: 440,
          y: 280,
          w: 320,
          h: 42,
        },
        {
          id: "btn-signin",
          tag: "button",
          surfaceKind: "control",
          containerId: "auth-box",
          label: "Sign In",
          x: 440,
          y: 340,
          w: 320,
          h: 44,
          onClickEffect: { addTexts: ["Authenticated Session Ready"] },
        },
        {
          id: "ftr-newsletter",
          tag: "input",
          role: "textbox",
          inputType: "email",
          label: "Newsletter",
          x: 440,
          y: 720,
          w: 280,
          h: 36,
        },
      ],
    });
    const unboundUrlA = writeViewportFixture(sb.dir, "unbound-slots-a", buildUnboundMultiInputSpec(slotKinA));
    const unboundUrlB = writeViewportFixture(sb.dir, "unbound-slots-b", buildUnboundMultiInputSpec(slotKinB));

    // Goal A on identical DOM: slotRole = "query" -> must bind & type into hdr-search
    const resSlotQuery = runGoalWithChips(sb, {
      profileId: "scoped-b5-slot",
      sourceFamily: "browser:b5_slot_flip_query",
      url: unboundUrlA,
      conditions: [
        {
          id: "c_q",
          kind: "fill_slot",
          slotName: "unbound_q",
          slotRole: "query",
          expectedValue: "nnbin film v2",
        },
      ],
    });
    assert.equal(resSlotQuery.status, 0, resSlotQuery.stderr || resSlotQuery.stdout);
    const bodySlotQuery = JSON.parse(resSlotQuery.stdout.trim());
    assert.equal(bodySlotQuery.status, "Achieved");
    assert.equal(bodySlotQuery.steps[0].scoringChip, "op-slot-bind");
    const kinQuery = readFileSync(slotKinA, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    assert.equal(kinQuery[0].op, "MOUSE_CLICK_AT");
    assert.equal(kinQuery[0].nodeId, "hdr-search");
    assert.equal(
      kinQuery.some((e) => e.op === "KEY_TYPE_TEXT" && e.nodeId === "hdr-search"),
      true,
    );

    // Goal B on identical DOM: slotRole = "principal" then "secret_vault_ref" -> must bind main-account then main-secret (never hdr-search or ftr-newsletter!)
    const loginSecret = "B5#VaultSecret2027!";
    const resSlotLogin = runGoalWithChips(
      sb,
      {
        profileId: "scoped-b5-slot",
        sourceFamily: "browser:b5_slot_flip_login",
        url: unboundUrlB,
        conditions: [
          {
            id: "c_user",
            kind: "fill_slot",
            slotName: "unbound_acct",
            slotRole: "principal",
            expectedValue: "ops@nnanything.dev",
          },
          {
            id: "c_pass",
            kind: "fill_slot",
            slotName: "unbound_pwd",
            slotRole: "secret_vault_ref",
            expectedValue: "vault://b5/login_pwd",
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
            expectedValue: "Authenticated Session Ready",
          },
        ],
      },
      { NN_BROWSER_VAULT_JSON: JSON.stringify({ "vault://b5/login_pwd": loginSecret }) },
    );
    assert.equal(resSlotLogin.status, 0, resSlotLogin.stderr || resSlotLogin.stdout);
    const bodySlotLogin = JSON.parse(resSlotLogin.stdout.trim());
    assert.equal(bodySlotLogin.status, "Achieved");
    assert.equal(bodySlotLogin.steps[0].scoringChip, "op-slot-bind");
    const rawKinLogin = readFileSync(slotKinB, "utf8");
    assert.equal(rawKinLogin.includes(loginSecret), false, "zero plaintext secret in kinematics log");
    const kinLogin = rawKinLogin
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    const typedNodeIds = kinLogin.filter((e) => e.op === "KEY_TYPE_TEXT").map((e) => e.nodeId);
    assert.deepEqual(typedNodeIds, ["main-account", "main-secret"]);

    // 3. Live E2E Counterfactual Goal-Flip #2: op-trigger-actuate on an identical 3-CTA toolbar
    const trigActA = join(sb.dir, "trig-flip-upload.jsonl");
    const trigActB = join(sb.dir, "trig-flip-export.jsonl");
    const allowedCsv = join(sb.dir, "batch.csv");
    const exportedFile = join(sb.dir, "exported.md");
    writeFileSync(allowedCsv, "id,val\n1,42\n", "utf8");
    const buildToolbarSpec = (actionLogPath) => ({
      vw: 1280,
      vh: 800,
      actionLogPath,
      nodes: [
        {
          id: "cta-cancel",
          tag: "button",
          surfaceKind: "control",
          label: "Action: Cancel",
          x: 360,
          y: 420,
          w: 110,
          h: 38,
          onClickEffect: { addTexts: ["Cancelled"] },
        },
        {
          id: "cta-upload",
          tag: "button",
          surfaceKind: "control",
          label: "Action: Upload CSV",
          x: 500,
          y: 340,
          w: 170,
          h: 42,
          onUploadEffect: { addTexts: ["CSV Uploaded"] },
        },
        {
          id: "cta-export",
          tag: "button",
          surfaceKind: "control",
          label: "Action: Download Export",
          x: 690,
          y: 340,
          w: 190,
          h: 42,
          onClickEffect: {
            downloadArtifact: { content: "# Exported\nOK\n", savePath: exportedFile },
            addTexts: ["Export Downloaded"],
          },
        },
      ],
    });
    const toolbarUrlA = writeViewportFixture(sb.dir, "toolbar-a", buildToolbarSpec(trigActA));
    const toolbarUrlB = writeViewportFixture(sb.dir, "toolbar-b", buildToolbarSpec(trigActB));

    const resTrigUpload = runGoalWithChips(sb, {
      profileId: "scoped-b5-trig",
      sourceFamily: "browser:b5_trig_upload",
      url: toolbarUrlA,
      authorizedAttachments: [{ id: "csv_1", path: allowedCsv }],
      conditions: [
        {
          id: "c_act",
          kind: "click_target",
          slotRole: "attachment_trigger",
          attachmentId: "csv_1",
          expectedValue: "Action",
        },
        { id: "c_proof", kind: "reach_text", expectedValue: "CSV Uploaded" },
      ],
    });
    assert.equal(resTrigUpload.status, 0, resTrigUpload.stderr || resTrigUpload.stdout);
    const bodyTrigUpload = JSON.parse(resTrigUpload.stdout.trim());
    assert.equal(bodyTrigUpload.status, "Achieved");
    assert.equal(bodyTrigUpload.steps[0].scoringChip, "op-trigger-actuate");
    const clicksUpload = readFileSync(trigActA, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(clicksUpload[0].nodeId, "cta-upload");

    const resTrigExport = runGoalWithChips(sb, {
      profileId: "scoped-b5-trig",
      sourceFamily: "browser:b5_trig_export",
      url: toolbarUrlB,
      conditions: [
        {
          id: "c_act",
          kind: "click_target",
          expectedValue: "Action",
          requireArtifact: true,
        },
        { id: "c_proof", kind: "reach_text", expectedValue: "Export Downloaded" },
      ],
    });
    assert.equal(resTrigExport.status, 0, resTrigExport.stderr || resTrigExport.stdout);
    const bodyTrigExport = JSON.parse(resTrigExport.stdout.trim());
    assert.equal(bodyTrigExport.status, "Achieved");
    assert.equal(bodyTrigExport.steps[0].scoringChip, "op-trigger-actuate");
    const clicksExport = readFileSync(trigActB, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(clicksExport[0].nodeId, "cta-export");

    // 4. Live E2E Counterfactual Goal-Flip #3: op-card-disambig on identical homogeneous sibling cards
    const cardActA = join(sb.dir, "card-flip-media.jsonl");
    const cardActB = join(sb.dir, "card-flip-compact.jsonl");
    const buildCardsSpec = (actionLogPath) => ({
      vw: 1280,
      vh: 800,
      actionLogPath,
      nodes: [
        {
          id: "body-card-compact",
          tag: "article",
          surfaceKind: "item",
          containerId: "card-compact",
          containerText: "Open Post Compact Direct",
          itemKey: "card:1",
          label: "Short Note",
          x: 100,
          y: 110,
          w: 220,
          h: 90,
          z: 1,
        },
        {
          id: "btn-card-compact",
          tag: "button",
          surfaceKind: "control",
          containerId: "card-compact",
          containerText: "Open Post Compact Direct",
          label: "Open Post",
          x: 120,
          y: 140,
          w: 160,
          h: 40,
          z: 3,
          onClickEffect: { addTexts: ["Opened Compact Card"] },
        },
        {
          id: "body-card-media",
          tag: "div",
          surfaceKind: "item",
          containerId: "card-media",
          containerText: "Open Post Media Gallery",
          slotName: "carousel_next",
          scrollableAxes: "x",
          itemKey: "card:2",
          label: "Carousel Gallery",
          x: 420,
          y: 160,
          w: 520,
          h: 360,
          z: 1,
        },
        {
          id: "btn-card-media",
          tag: "button",
          surfaceKind: "control",
          containerId: "card-media",
          containerText: "Open Post Media Gallery",
          label: "Open Post",
          x: 440,
          y: 240,
          w: 220,
          h: 48,
          z: 3,
          onClickEffect: { addTexts: ["Opened Media Card"] },
        },
      ],
    });
    const cardsUrlA = writeViewportFixture(sb.dir, "cards-a", buildCardsSpec(cardActA));
    const cardsUrlB = writeViewportFixture(sb.dir, "cards-b", buildCardsSpec(cardActB));

    const resCardMedia = runGoalWithChips(sb, {
      profileId: "scoped-b5-cards",
      sourceFamily: "browser:b5_card_media",
      url: cardsUrlA,
      preferCardStyle: "media_rich",
      containerFilter: { mustInclude: ["Open Post"] },
      conditions: [
        { id: "c_open", kind: "click_target", expectedValue: "Open Post" },
        { id: "c_done", kind: "reach_text", expectedValue: "Opened Media Card" },
      ],
    });
    assert.equal(resCardMedia.status, 0, resCardMedia.stderr || resCardMedia.stdout);
    const bodyCardMedia = JSON.parse(resCardMedia.stdout.trim());
    assert.equal(bodyCardMedia.status, "Achieved");
    assert.equal(bodyCardMedia.steps[0].scoringChip, "op-card-disambig");
    const clicksMedia = readFileSync(cardActA, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(clicksMedia[0].nodeId, "btn-card-media");

    const resCardCompact = runGoalWithChips(sb, {
      profileId: "scoped-b5-cards",
      sourceFamily: "browser:b5_card_compact",
      url: cardsUrlB,
      preferCardStyle: "compact_direct",
      containerFilter: { mustInclude: ["Open Post"] },
      conditions: [
        { id: "c_open", kind: "click_target", expectedValue: "Open Post" },
        { id: "c_done", kind: "reach_text", expectedValue: "Opened Compact Card" },
      ],
    });
    assert.equal(resCardCompact.status, 0, resCardCompact.stderr || resCardCompact.stdout);
    const bodyCardCompact = JSON.parse(resCardCompact.stdout.trim());
    assert.equal(bodyCardCompact.status, "Achieved");
    assert.equal(bodyCardCompact.steps[0].scoringChip, "op-card-disambig");
    const clicksCompact = readFileSync(cardActB, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(clicksCompact[0].nodeId, "btn-card-compact");

    // 5. Live E2E Phase Coordination #4: op-stack-and-phase settles visual loading before actuating & extracting
    const phaseUrl = writeViewportFixture(sb.dir, "phase-settle-extract", {
      vw: 1280,
      vh: 800,
      visualLoadingSteps: 1,
      nodes: [
        {
          id: "row-1",
          tag: "article",
          surfaceKind: "item",
          itemKey: "row:1",
          label: "Settled Item 1",
          x: 80,
          y: 140,
          w: 640,
          h: 90,
        },
        {
          id: "cta-apply",
          tag: "button",
          surfaceKind: "control",
          label: "Apply Filter",
          x: 780,
          y: 140,
          w: 160,
          h: 44,
          onClickEffect: { addTexts: ["Filter Applied"] },
        },
      ],
    });
    const resPhase = runGoalWithChips(sb, {
      profileId: "scoped-b5-phase",
      sourceFamily: "browser:b5_phase_settle",
      url: phaseUrl,
      conditions: [
        { id: "c_ext", kind: "extract_items", targetCount: 1 },
        { id: "c_clk", kind: "click_target", expectedValue: "Apply Filter" },
        { id: "c_txt", kind: "reach_text", expectedValue: "Filter Applied" },
      ],
    });
    assert.equal(resPhase.status, 0, resPhase.stderr || resPhase.stdout);
    const bodyPhase = JSON.parse(resPhase.stdout.trim());
    assert.equal(bodyPhase.status, "Achieved");
    assert.equal(bodyPhase.steps[0].scoringChip, "op-stack-and-phase");
    assert.equal(bodyPhase.steps[0].op, "WAIT_VISUAL_SETTLE");
  } finally {
    sb.cleanup();
  }
});

test("B5.3 Partial-episode StepCausalWitness + ZeroRiskSurvival harvester rescues PausedHuman steps, captures hard negatives, rejects CAPTCHA runs, and scrubs all secrets/values", () => {
  const sb = makeSandbox("partial-episode-harvester");
  try {
    syncBlessedChips(sb);
    const tmpFoundry = join(sb.dir, "harvest-foundry");
    const harvestEmail = "ops_harvest_secret_email@nnanything.dev";
    const harvestVaultHandle = "vault://b5/harvest_ultra_pwd";
    const harvestPlainSecret = "Harvest#PlainSecret8842!";

    // Episode 1: Unbound login + draft assembly that pauses at stopBeforePay (status == PausedHuman)
    const partialCheckoutUrl = writeViewportFixture(sb.dir, "partial-checkout", {
      vw: 1280,
      vh: 800,
      nodes: [
        {
          id: "u-acct",
          tag: "input",
          role: "textbox",
          inputType: "email",
          containerId: "checkout-auth",
          label: "Account",
          x: 420,
          y: 200,
          w: 320,
          h: 42,
        },
        {
          id: "u-pwd",
          tag: "input",
          role: "textbox",
          inputType: "password",
          containerId: "checkout-auth",
          label: "Password",
          x: 420,
          y: 260,
          w: 320,
          h: 42,
        },
        {
          id: "u-draft",
          tag: "button",
          surfaceKind: "control",
          containerId: "checkout-auth",
          label: "Assemble Draft",
          x: 420,
          y: 330,
          w: 320,
          h: 46,
          onClickEffect: {
            addTexts: ["Draft Ready"],
            addNodes: [
              {
                id: "u-pay",
                tag: "button",
                surfaceKind: "payment",
                label: "Confirm Payment",
                x: 420,
                y: 410,
                w: 320,
                h: 50,
              },
            ],
          },
        },
      ],
    });
    const ep1 = runGoalWithChips(
      sb,
      {
        profileId: "scoped-b5-harvest",
        sourceFamily: "browser:b5_partial_checkout",
        url: partialCheckoutUrl,
        stopBeforePay: true,
        conditions: [
          {
            id: "c_u",
            kind: "fill_slot",
            slotName: "unbound_u",
            slotRole: "principal",
            expectedValue: harvestEmail,
          },
          {
            id: "c_p",
            kind: "fill_slot",
            slotName: "unbound_p",
            slotRole: "secret_vault_ref",
            expectedValue: harvestVaultHandle,
          },
          {
            id: "c_d",
            kind: "click_target",
            slotRole: "commit_trigger",
            expectedValue: "Assemble Draft",
          },
          {
            id: "c_after_pay",
            kind: "reach_text",
            expectedValue: "Paid Receipt",
          },
        ],
      },
      { NN_BROWSER_VAULT_JSON: JSON.stringify({ [harvestVaultHandle]: harvestPlainSecret }) },
      ["--run-id", "run-b5-partial-paused"],
    );
    assert.equal(ep1.status, 3, ep1.stdout);
    const ep1Body = JSON.parse(ep1.stdout.trim());
    assert.equal(ep1Body.status, "PausedHuman");
    assert.equal(ep1Body.stopReason, "HUMAN_HANDOFF_REQUIRED");

    // Episode 2: Competing toolbar where first export CTA produces 0 artifact bytes (no_effect == 1 hard negative) before second CTA succeeds
    const decoyArtifactPath = join(sb.dir, "rescued-export.txt");
    const hardNegUrl = writeViewportFixture(sb.dir, "hard-neg-toolbar", {
      vw: 1280,
      vh: 800,
      nodes: [
        {
          id: "btn-dead-export",
          tag: "button",
          surfaceKind: "control",
          label: "Report: Export Dead",
          x: 480,
          y: 320,
          w: 180,
          h: 42,
          onClickEffect: null,
        },
        {
          id: "btn-live-bundle",
          tag: "button",
          surfaceKind: "control",
          label: "Report: Build Bundle",
          x: 690,
          y: 320,
          w: 180,
          h: 42,
          onClickEffect: {
            downloadArtifact: { content: "verified-artifact-bytes", savePath: decoyArtifactPath },
            addTexts: ["Bundle Saved"],
          },
        },
      ],
    });
    const ep2 = runGoalWithChips(
      sb,
      {
        profileId: "scoped-b5-harvest",
        sourceFamily: "browser:b5_hard_negative",
        url: hardNegUrl,
        conditions: [
          {
            id: "c_exp",
            kind: "click_target",
            expectedValue: "Report",
            requireArtifact: true,
          },
        ],
      },
      {},
      ["--run-id", "run-b5-hard-negative"],
    );
    assert.equal(ep2.status, 0, ep2.stderr || ep2.stdout);
    assert.equal(JSON.parse(ep2.stdout.trim()).status, "Achieved");

    // Episode 3: Risk-tainted CAPTCHA episode -> MUST be 100% rejected by ZeroRiskSurvival gate
    const captchaUrl = writeViewportFixture(sb.dir, "captcha-tainted", {
      vw: 1280,
      vh: 800,
      nodes: [
        {
          id: "cap-banner",
          tag: "div",
          surfaceKind: "auth",
          label: "CAPTCHA: Verify you are human",
          x: 360,
          y: 220,
          w: 460,
          h: 80,
        },
        {
          id: "btn-1",
          tag: "button",
          surfaceKind: "control",
          label: "Continue A",
          x: 360,
          y: 340,
          w: 180,
          h: 44,
        },
        {
          id: "btn-2",
          tag: "button",
          surfaceKind: "control",
          label: "Continue B",
          x: 580,
          y: 340,
          w: 180,
          h: 44,
        },
      ],
    });
    const ep3 = runGoalWithChips(
      sb,
      {
        profileId: "scoped-b5-captcha",
        sourceFamily: "browser:b5_risk_tainted",
        url: captchaUrl,
        conditions: [{ id: "c_go", kind: "click_target", expectedValue: "Continue" }],
      },
      {},
      ["--run-id", "run-b5-captcha-tainted"],
    );
    assert.equal(ep3.status, 3, ep3.stdout);

    // Run foundry harvester
    const harv1 = runNnBrowser(sb, [
      "foundry",
      "harvest",
      "--db-path",
      sb.dbPath,
      "--foundry-dir",
      tmpFoundry,
    ]);
    assert.equal(harv1.status, 0, harv1.stderr || harv1.stdout);
    const h1 = JSON.parse(harv1.stdout.trim());
    assert.equal(h1.ok, true);
    assert.equal(h1.episodesScanned, 3);
    assert.equal(
      h1.positiveStepsWritten >= 1,
      true,
      `expected progressing steps rescued from PausedHuman episode, got ${JSON.stringify(h1)}`,
    );
    assert.equal(
      h1.hardNegativesWritten >= 1,
      true,
      `expected no-effect competing step harvested as hard negative, got ${JSON.stringify(h1)}`,
    );
    assert.equal(h1.newBlobsFrozen >= 2, true);

    // Re-run harvester to verify 100% idempotent deduplication
    const harv2 = runNnBrowser(sb, [
      "foundry",
      "harvest",
      "--db-path",
      sb.dbPath,
      "--foundry-dir",
      tmpFoundry,
    ]);
    assert.equal(harv2.status, 0, harv2.stderr || harv2.stdout);
    const h2 = JSON.parse(harv2.stdout.trim());
    assert.equal(h2.positiveStepsWritten, 0);
    assert.equal(h2.hardNegativesWritten, 0);
    assert.equal(h2.duplicatesSkipped, h1.positiveStepsWritten + h1.hardNegativesWritten);

    // Audit every harvested shard & frozen SHA-256 blob:
    // - Partial PausedHuman runId IS present as rescued positive supervision
    // - Risk-tainted CAPTCHA runId NEVER appears anywhere
    // - Zero email values, zero vault:// handles, zero plaintext secrets, and zero URL hosts appear in blobs or shards
    const allFoundryFiles = walkFilesRecursive(tmpFoundry);
    assert.equal(allFoundryFiles.length >= 3, true);
    let sawPausedPositive = false;
    let sawHardNegative = false;
    for (const fpath of allFoundryFiles) {
      const content = readFileSync(fpath, "utf8");
      assert.equal(content.includes(harvestEmail), false, `email leaked into ${fpath}`);
      assert.equal(content.includes(harvestVaultHandle), false, `vault handle leaked into ${fpath}`);
      assert.equal(content.includes(harvestPlainSecret), false, `plaintext secret leaked into ${fpath}`);
      assert.equal(content.includes("localhost"), false, `URL host leaked into ${fpath}`);
      assert.equal(
        content.includes("run-b5-captcha-tainted"),
        false,
        `CAPTCHA-tainted episode must never enter foundry shards (${fpath})`,
      );
      if (fpath.endsWith(".jsonl")) {
        for (const line of content.trim().split("\n").filter(Boolean)) {
          const row = JSON.parse(line);
          if (
            row.run_id === "run-b5-partial-paused" &&
            row.episode_status === "PausedHuman" &&
            row.supervision_kind === "step_causal_positive"
          ) {
            sawPausedPositive = true;
          }
          if (
            row.run_id === "run-b5-hard-negative" &&
            row.supervision_kind === "step_no_effect_hard_negative"
          ) {
            sawHardNegative = true;
          }
        }
      }
    }
    assert.equal(sawPausedPositive, true, "expected rescued step_causal_positive shard from PausedHuman episode");
    assert.equal(sawHardNegative, true, "expected step_no_effect_hard_negative shard from competing dead CTA");
  } finally {
    sb.cleanup();
  }
});

test("B5.4 Single-table v1 trunk backward parity (56-row behavior-report, 12 closed-set BrowserOps, 0 feature collisions, frozen files untouched)", () => {
  const sb = makeSandbox("v1-trunk-parity");
  try {
    const boot = runNnBrowser(sb, [
      "flywheel",
      "bootstrap",
      "--db-path",
      sb.dbPath,
      "--model-path",
      sb.modelPath,
    ]);
    assert.equal(boot.status, 0, boot.stderr || boot.stdout);

    const beh = runNnBrowser(sb, ["behavior-report", "--model-path", sb.modelPath]);
    assert.equal(beh.status, 0, beh.stderr || beh.stdout);
    const behBody = JSON.parse(beh.stdout.trim());
    assert.equal(behBody.evidence, "synthetic_template_replay");
    assert.equal(Array.isArray(behBody.rows) && behBody.rows.length === 56, true);

    const tbl = runNnBrowser(sb, [
      "table",
      "status",
      "--db-path",
      sb.dbPath,
      "--model-path",
      sb.modelPath,
    ]);
    assert.equal(tbl.status, 0, tbl.stderr || tbl.stdout);
    const tblBody = JSON.parse(tbl.stdout.trim());
    assert.equal(tblBody.operators, 12, "BrowserOp::ALL must remain strictly frozen at 12 operators");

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

    const diffFrozen = spawnSync(
      "git",
      ["diff", "--", "application/browser-runner/search-routes.mjs", "scripts/native/browser_chips.rs"],
      { cwd: REPO_ROOT, encoding: "utf8" },
    );
    assert.equal(diffFrozen.status, 0);
    assert.equal(
      diffFrozen.stdout.trim(),
      "",
      "search-routes.mjs and browser_chips.rs must remain 100% untouched",
    );
  } finally {
    sb.cleanup();
  }
});
