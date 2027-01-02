import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const REPO_ROOT = resolve(".");
const BIN_PATH = process.env.NN_BROWSER_TEST_BIN
  ? resolve(process.env.NN_BROWSER_TEST_BIN)
  : existsSync(join(REPO_ROOT, "dist/browser-target/release/nn-browser"))
    ? join(REPO_ROOT, "dist/browser-target/release/nn-browser")
    : join(REPO_ROOT, "dist/bin/nn-browser");
const DRIVER_PATH = join(REPO_ROOT, "application/browser-runner/driver.mjs");
const INSTALLER_PATH = join(REPO_ROOT, "application/browser-runner/install-global.mjs");
const MODEL_PATH =
  process.env.NN_BROWSER_EMBED_MODEL ||
  (existsSync("/Users/fanzhang/.nn-node/models/nn-browser-policy.nnbin")
    ? "/Users/fanzhang/.nn-node/models/nn-browser-policy.nnbin"
    : join(REPO_ROOT, "dist/models/nn-browser-policy.nnbin"));
const CHIPS_DIR = existsSync("/Users/fanzhang/.nn-node/chips/nn-browser")
  ? "/Users/fanzhang/.nn-node/chips/nn-browser"
  : join(REPO_ROOT, "dist/chips/nn-browser");
const FOUNDRY_SRC = "/Volumes/Intel/nn-browser-foundry";
const LOOPBACK_ORIGIN = ["http", "://", "localhost"].join("");

function makeSandbox(prefix) {
  const dir = mkdtempSync(join(tmpdir(), `nnb-v21-${prefix}-`));
  const dbPath = join(dir, "state.sqlite3");
  const modelPath = join(dir, "policy.nnbin");
  const preloadPath = join(dir, "fetch-fixture-preload.cjs");
  copyFileSync(MODEL_PATH, modelPath);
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

function runCli(sb, args, extraEnv = {}) {
  return spawnSync(BIN_PATH, args, {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: 45_000,
    env: {
      ...process.env,
      HOME: sb.dir,
      NN_NODE_HOME: sb.dir,
      NN_BROWSER_BACKEND: "http-viewport",
      NN_BROWSER_PLAYWRIGHT: "",
      NN_BROWSER_DRIVER_PATH: DRIVER_PATH,
      NN_BROWSER_MODEL_PATH: sb.modelPath,
      NODE_OPTIONS: sb.nodeOptions,
      ...extraEnv,
    },
  });
}

test("v2.1-1: global --help short-circuits every subcommand with zero side effects and unknown flags fail closed", () => {
  const sb = makeSandbox("help");
  try {
    const sentinelFoundry = join(sb.dir, "untouched-foundry");
    const sentinelDb = join(sb.dir, "untouched.sqlite3");

    for (const argv of [
      ["foundry", "evolve", "--help", "--foundry-dir", sentinelFoundry, "--db-path", sentinelDb],
      ["foundry", "harvest", "-h", "--foundry-dir", sentinelFoundry, "--db-path", sentinelDb],
      ["chips", "sync", "--help", "--foundry-dir", sentinelFoundry],
      ["flywheel", "tick", "--help", "--db-path", sentinelDb],
      ["run", "--help", "--db-path", sentinelDb],
    ]) {
      const res = runCli(sb, argv, { NN_BROWSER_FOUNDRY_DIR: sentinelFoundry });
      assert.equal(res.status, 0, `expected RC=0 on ${argv.join(" ")}: ${res.stderr}`);
      assert.match(res.stdout, /Usage:/);
      assert.equal(existsSync(sentinelFoundry), false);
      assert.equal(existsSync(sentinelDb), false);
    }

    for (const bad of [
      ["foundry", "evolve", "--bogus-flag"],
      ["chips", "status", "--unknown-opt"],
      ["flywheel", "status", "--unknown-opt"],
    ]) {
      const res = runCli(sb, bad, { NN_BROWSER_FOUNDRY_DIR: sentinelFoundry });
      assert.equal(res.status, 1, `expected RC=1 on ${bad.join(" ")}`);
      assert.equal(JSON.parse(res.stdout).errorCode, "ARGUMENTS_INVALID");
    }
  } finally {
    sb.cleanup();
  }
});

test("v2.1-2: flywheel incompleteSteps growth is strictly bounded while preserving 100% of labeled steps and anchors", () => {
  const sb = makeSandbox("compact");
  try {
    const initTick = runCli(sb, [
      "flywheel",
      "tick",
      "--db-path",
      sb.dbPath,
      "--model-path",
      sb.modelPath,
    ]);
    assert.equal(initTick.status, 0, initTick.stderr || initTick.stdout);

    const seedSql = [];
    for (let k = 0; k < 40; k += 1) {
      const rid = `run-synth-fail-${k}`;
      seedSql.push(
        `INSERT INTO episodes (run_id, profile_id, goal_kind, goal_json, source_family, split_bucket, status, stop_reason, bound_model_digest, max_steps, step_count, observation_complete, created_at_ms, updated_at_ms) VALUES ('${rid}','iso-c','browser_goal','{}','fam:test','train','Unachievable','BUDGET', 'seed', 8, 2, 1, ${1700000000000 + k}, ${1700000000100 + k});`,
      );
      seedSql.push(
        `INSERT INTO decision_steps (run_id, step_idx, frame_id, source_family, split_bucket, is_anchor, bound_model_digest, chosen_idx, chosen_op, chosen_elem_key, candidates_json, gold_idx, label_status, label_reason) VALUES ('${rid}', 0, 1, 'fam:test', 'train', 0, 'seed', 0, 'WHEEL_SCROLL', '', '[1,2,3,4,5,6,7,8,9,10]', -1, 'incomplete', 'NO_CAUSAL_PROGRESS_WITNESS');`,
      );
      seedSql.push(
        `INSERT INTO decision_steps (run_id, step_idx, frame_id, source_family, split_bucket, is_anchor, bound_model_digest, chosen_idx, chosen_op, chosen_elem_key, candidates_json, gold_idx, label_status, label_reason) VALUES ('${rid}', 1, 1, 'fam:test', 'train', 0, 'seed', 0, 'STOP_UNACHIEVABLE', '', '[1,2,3,4,5,6,7,8,9,10]', -1, 'incomplete', 'NO_CAUSAL_PROGRESS_WITNESS');`,
      );
    }
    seedSql.push(
      `INSERT INTO episodes (run_id, profile_id, goal_kind, goal_json, source_family, split_bucket, status, stop_reason, bound_model_digest, max_steps, step_count, observation_complete, created_at_ms, updated_at_ms) VALUES ('run-synth-ok','iso-c','browser_goal','{}','fam:ok','train','Achieved','STOP_ACHIEVED', 'seed', 8, 1, 1, 1700000999000, 1700000999100);`,
    );
    for (let j = 0; j < 6; j += 1) {
      seedSql.push(
        `INSERT INTO decision_steps (run_id, step_idx, frame_id, source_family, split_bucket, is_anchor, bound_model_digest, chosen_idx, chosen_op, chosen_elem_key, candidates_json, gold_idx, label_status, label_reason) VALUES ('run-synth-ok', ${j}, 1, 'fam:ok', 'train', 0, 'seed', 0, 'EXTRACT_VIEWPORT_BATCH', '', '[]', 0, 'labeled', 'required_progress_verified');`,
      );
    }
    const sq = spawnSync("sqlite3", [sb.dbPath, seedSql.join("\n")], { encoding: "utf8" });
    assert.equal(sq.status, 0, sq.stderr);

    const comp = runCli(sb, [
      "flywheel",
      "compact",
      "--db-path",
      sb.dbPath,
      "--max-incomplete",
      "12",
      "--max-failed-episodes",
      "10",
      "--vacuum",
    ]);
    assert.equal(comp.status, 0, comp.stderr || comp.stdout);
    const body = JSON.parse(comp.stdout);
    assert.equal(body.ok, true);
    assert.equal(body.incompleteBefore, 80);
    assert.ok(body.incompleteAfter <= 12);
    assert.equal(body.failedEpisodesPruned, 30);
    assert.equal(body.vacuumed, true);

    const status = JSON.parse(
      runCli(sb, ["flywheel", "status", "--db-path", sb.dbPath, "--model-path", sb.modelPath]).stdout,
    );
    assert.equal(status.labeledSteps, 62);
    assert.ok(status.incompleteSteps <= 12);
    assert.equal(status.incompleteCap, 32);
  } finally {
    sb.cleanup();
  }
});

test("v2.1-3: --teacher-force with installed v2 chips, <think> stripping, teacherFailureReason, and >=1.5x same-role form amplification", () => {
  const sb = makeSandbox("teacher");
  try {
    const formUrl = writeViewportFixture(sb.dir, "two-slot-form", {
      vw: 1280,
      vh: 800,
      nodes: [
        {
          id: "slot_name",
          tag: "input",
          inputType: "text",
          editable: true,
          surfaceKind: "input",
          label: "Customer Name",
          slotName: "custname",
          x: 120,
          y: 160,
          w: 280,
          h: 40,
        },
        {
          id: "slot_email",
          tag: "input",
          inputType: "email",
          editable: true,
          surfaceKind: "input",
          label: "Customer Email",
          slotName: "custemail",
          x: 120,
          y: 230,
          w: 280,
          h: 40,
        },
      ],
    });

    const thinkTeacher = join(sb.dir, "think-teacher.mjs");
    writeFileSync(
      thinkTeacher,
      `let raw = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => { raw += c; });
process.stdin.on("end", () => {
  const ir = JSON.parse(raw);
  const cand = ir.legalCandidates.find((c) => c.op === "MOUSE_CLICK_AT") || ir.legalCandidates[0];
  console.log(JSON.stringify({
    choices: [{
      message: {
        content: "<think>Evaluating competing slot candidates before JSON emission...</think>\\n" +
          JSON.stringify({ chosenIndex: cand.index, chosenElemKey: cand.elemKey, op: cand.op, pacingProfile: "CarefulForm" })
      }
    }]
  }));
});
`,
      "utf8",
    );

    const goal = {
      profileId: "iso-v21-teacher",
      url: formUrl,
      allowLoopbackFixture: true,
      maxSteps: 10,
      conditions: [
        { id: "n", kind: "fill_slot", slotName: "custname", expectedValue: "Ada" },
        { id: "e", kind: "fill_slot", slotName: "custemail", expectedValue: "ada@example.invalid" },
      ],
    };

    const liveRes = runCli(sb, [
      "run",
      "--db-path",
      sb.dbPath,
      "--model-path",
      sb.modelPath,
      "--driver-path",
      DRIVER_PATH,
      "--chips-dir",
      CHIPS_DIR,
      "--teacher-cmd",
      thinkTeacher,
      "--teacher-force",
      "--goal",
      JSON.stringify(goal),
    ]);
    assert.equal(liveRes.status, 0, liveRes.stderr || liveRes.stdout);
    const liveOut = JSON.parse(liveRes.stdout);
    assert.equal(liveOut.status, "Achieved");
    assert.ok(liveOut.teacherCalls >= 1);
    assert.ok(liveOut.teacherAcceptedCount >= 1);
    const acceptedStep = liveOut.steps.find((s) => s.teacherAccepted);
    assert.ok(acceptedStep);
    assert.equal(acceptedStep.teacherFailureReason, null);

    const hallTeacher = join(sb.dir, "hall-teacher.mjs");
    writeFileSync(
      hallTeacher,
      `process.stdin.resume();process.stdin.on("end",()=>{console.log(JSON.stringify({chosenIndex:99,chosenElemKey:"el-99999",op:"MOUSE_CLICK_AT"}));});\n`,
      "utf8",
    );
    const advRes = runCli(sb, [
      "run",
      "--db-path",
      sb.dbPath,
      "--model-path",
      sb.modelPath,
      "--driver-path",
      DRIVER_PATH,
      "--chips-dir",
      CHIPS_DIR,
      "--teacher-cmd",
      hallTeacher,
      "--teacher-force",
      "--goal",
      JSON.stringify(goal),
    ]);
    assert.equal(advRes.status, 0, advRes.stderr || advRes.stdout);
    const advOut = JSON.parse(advRes.stdout);
    assert.equal(advOut.status, "Achieved");
    assert.ok(advOut.teacherCalls >= 1);
    assert.equal(advOut.teacherAcceptedCount, 0);
    const fbStep = advOut.steps.find((s) => s.teacherEscalated);
    assert.equal(fbStep.teacherFailureReason, "unmatched_candidate");

    if (existsSync(FOUNDRY_SRC)) {
      const stagedFoundry = join(sb.dir, "foundry");
      mkdirSync(join(stagedFoundry, "blobs"), { recursive: true });
      for (const op of ["op-slot-bind", "op-trigger-actuate", "op-card-disambig", "op-stack-and-phase"]) {
        mkdirSync(join(stagedFoundry, "operators", op, "02_daily_shards"), { recursive: true });
      }
      const harv = JSON.parse(
        runCli(sb, ["foundry", "harvest", "--db-path", sb.dbPath, "--foundry-dir", stagedFoundry]).stdout,
      );
      assert.equal(harv.ok, true);
      assert.ok(harv.positiveStepsWritten >= 1);
      const amp = JSON.parse(
        runCli(sb, ["foundry", "amplify", "--foundry-dir", stagedFoundry]).stdout,
      );
      assert.equal(amp.ok, true);
      assert.ok(amp.amplificationFactor >= 1.5, `expected >= 1.5x, got ${amp.amplificationFactor}`);
      assert.ok(amp.counterfactualFlipsSynthesized >= 1);
    }
  } finally {
    sb.cleanup();
  }
});

test("v2.1-4: read --profile-id CLI contract + driver/installer structural hardening (inner scroll pane, HN/Lobsters feed cards, --no-schedule, oMLX non-thinking)", () => {
  const sb = makeSandbox("read-dom");
  try {
    const captureLog = join(sb.dir, "open-req.json");
    const stubDriver = join(sb.dir, "stub-read-driver.mjs");
    writeFileSync(
      stubDriver,
      `import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
for await (const line of rl) {
  const cmd = JSON.parse(line);
  if (cmd.cmd === "OPEN") {
    writeFileSync(${JSON.stringify(captureLog)}, JSON.stringify(cmd));
    process.stdout.write(JSON.stringify({ ok: true, mode: "stub" }) + "\\n");
  } else if (cmd.cmd === "OBSERVE") {
    const itemFields = JSON.stringify({ key: "block:0", blockKind: "paragraph", text: "Welcome to The Rust Edition Guide!", evidenceStatus: "observed" });
    process.stdout.write(JSON.stringify({
      ok: true,
      frame: {
        docEpoch: 1, frameRev: 1, vw: 1280, vh: 800, scrollX: 0, scrollY: 0, maxScrollY: 0,
        stackDepth: 1, surfaceLayerKind: "root_page", anchorScrollY: 0,
        activeElemKey: "", activeEditable: false, hasBlockingModal: false,
        hasAuthBarrier: false, hasCaptchaBarrier: false, hasPaymentBarrier: false,
        visualLoading: false, inflightMutations: 0, unassessedBlockingGap: false,
        unassessedRegions: [], visibleTexts: ["Welcome to The Rust Edition Guide!"], modalTexts: [],
        hasForegroundText: true, validationErrorCount: 0, hasErrorAlert: false,
        streamActive: false, streamProgress: 0,
        elements: [{
          elemKey: "el-1", containerElemKey: "", containerMatchState: "none",
          tag: "p", role: "generic", inputType: "", surfaceKind: "item",
          exposureState: "exposed", enabled: true, editable: false, focused: false, inModal: false,
          clippedX: 80, clippedY: 80, clippedW: 680, clippedH: 48, hitX: 420, hitY: 104,
          effectiveOpacity: 1, visibleLabel: "Welcome to The Rust Edition Guide!",
          scrollableAxes: "none", domObservation: true, revealWord: false, riskText: false,
          allowRevealNav: true, sameOrigin: false, riskPath: false,
          currentValue: "", targetSlotName: "", goalMatchScore: 0,
          itemKey: "block:0", itemFieldsJson: itemFields
        }]
      }
    }) + "\\n");
  } else if (cmd.cmd === "ACTUATE") {
    const itemFields = JSON.stringify({ key: "block:0", blockKind: "paragraph", text: "Welcome to The Rust Edition Guide!", evidenceStatus: "observed" });
    process.stdout.write(JSON.stringify({
      ok: true, actuationStatus: "executed", refusalCode: "", domAddedCount: 0, latencyMs: 5,
      extractedItems: [{ itemKey: "block:0", fieldsJson: itemFields }],
      frame: {
        docEpoch: 1, frameRev: 2, vw: 1280, vh: 800, scrollX: 0, scrollY: 0, maxScrollY: 0,
        stackDepth: 1, surfaceLayerKind: "root_page", anchorScrollY: 0,
        activeElemKey: "", activeEditable: false, hasBlockingModal: false,
        hasAuthBarrier: false, hasCaptchaBarrier: false, hasPaymentBarrier: false,
        visualLoading: false, inflightMutations: 0, unassessedBlockingGap: false,
        unassessedRegions: [], visibleTexts: ["Welcome to The Rust Edition Guide!"], modalTexts: [],
        hasForegroundText: true, validationErrorCount: 0, hasErrorAlert: false,
        streamActive: false, streamProgress: 0,
        elements: [{
          elemKey: "el-1", containerElemKey: "", containerMatchState: "none",
          tag: "p", role: "generic", inputType: "", surfaceKind: "item",
          exposureState: "exposed", enabled: true, editable: false, focused: false, inModal: false,
          clippedX: 80, clippedY: 80, clippedW: 680, clippedH: 48, hitX: 420, hitY: 104,
          effectiveOpacity: 1, visibleLabel: "Welcome to The Rust Edition Guide!",
          scrollableAxes: "none", domObservation: true, revealWord: false, riskText: false,
          allowRevealNav: true, sameOrigin: false, riskPath: false,
          currentValue: "", targetSlotName: "", goalMatchScore: 0,
          itemKey: "block:0", itemFieldsJson: itemFields
        }]
      }
    }) + "\\n");
  } else if (cmd.cmd === "CLOSE") {
    process.stdout.write(JSON.stringify({ ok: true }) + "\\n");
    break;
  }
}
`,
      "utf8",
    );

    const readRes = runCli(
      sb,
      [
        "read",
        "--url",
        "https://doc.rust-lang.org/edition-guide/introduction.html",
        "--profile-id",
        "isolated-rw2-custom",
        "--max-chars",
        "2000",
        "--max-steps",
        "6",
        "--db-path",
        sb.dbPath,
      ],
      { NN_BROWSER_DRIVER_PATH: stubDriver, NODE_OPTIONS: "" },
    );
    assert.equal(readRes.status, 0, readRes.stderr || readRes.stdout);
    const readBody = JSON.parse(readRes.stdout);
    assert.equal(readBody.status, "Achieved");
    const openCmd = JSON.parse(readFileSync(captureLog, "utf8"));
    assert.equal(openCmd.profileId ?? openCmd.goal?.profileId, "isolated-rw2-custom");
    assert.equal(openCmd.goal.goalKind, "page_read");

    const badProf = runCli(
      sb,
      [
        "read",
        "--url",
        "https://doc.rust-lang.org/edition-guide/introduction.html",
        "--profile-id",
        "Default",
        "--db-path",
        sb.dbPath,
      ],
      { NN_BROWSER_DRIVER_PATH: stubDriver, NODE_OPTIONS: "" },
    );
    assert.equal(badProf.status, 4);
    assert.equal(JSON.parse(badProf.stdout).errorCode, "FORBIDDEN_DEFAULT_PROFILE");

    const driverSrc = readFileSync(DRIVER_PATH, "utf8");
    assert.match(driverSrc, /#page-wrapper, main, \[role='main'\]/);
    assert.match(driverSrc, /mode:\s*"primary_pane"/);
    assert.match(driverSrc, /li\[id\],\s*li\.story,\s*tr\.athing,\s*tr\.comtr,\s*\.comment,\s*\.commtext/);
    assert.match(driverSrc, /previousElementSibling\.classList\.contains\("athing"\)/);

    const installerSrc = readFileSync(INSTALLER_PATH, "utf8");
    assert.match(installerSrc, /arg === "--no-timer" \|\| arg === "--no-schedule"/);

    const teacherSrc = readFileSync(join(REPO_ROOT, "scripts/native/browser_teacher.rs"), "utf8");
    assert.match(teacherSrc, /"chat_template_kwargs":\s*\{\s*"enable_thinking":\s*false\s*\}/);
  } finally {
    sb.cleanup();
  }
});
