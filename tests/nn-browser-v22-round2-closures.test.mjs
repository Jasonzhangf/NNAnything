import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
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
  : existsSync(join(REPO_ROOT, "target/release/nn-browser"))
    ? join(REPO_ROOT, "target/release/nn-browser")
    : existsSync(join(REPO_ROOT, "dist/browser-target/release/nn-browser"))
      ? join(REPO_ROOT, "dist/browser-target/release/nn-browser")
      : join(REPO_ROOT, "dist/bin/nn-browser");
const DRIVER_PATH = join(REPO_ROOT, "application/browser-runner/driver.mjs");
const MODEL_PATH =
  process.env.NN_BROWSER_EMBED_MODEL ||
  (existsSync("/Users/fanzhang/.nn-node/models/nn-browser-policy.nnbin")
    ? "/Users/fanzhang/.nn-node/models/nn-browser-policy.nnbin"
    : join(REPO_ROOT, "dist/models/nn-browser-policy.nnbin"));
const CHIPS_DIR = existsSync("/Users/fanzhang/.nn-node/chips/nn-browser")
  ? "/Users/fanzhang/.nn-node/chips/nn-browser"
  : join(REPO_ROOT, "dist/chips/nn-browser");
const LOOPBACK_ORIGIN = ["http", "://", "localhost"].join("");

function makeSandbox(prefix) {
  const dir = mkdtempSync(join(tmpdir(), `nnb-v22-${prefix}-`));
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
      NN_BROWSER_CHIPS_DIR: CHIPS_DIR,
      NN_BROWSER_TIME_SCALE: "0.02",
      NODE_OPTIONS: sb.nodeOptions,
      ...extraEnv,
    },
  });
}

function httpbinFormsPostNodes() {
  // Exact 13-element geometry & <form> container snapshot from https://httpbin.org/forms/post
  return [
    { id: "hb-1", tag: "input", inputType: "", slotName: "custname", containerId: "hb-form", label: "", x: 117.31, y: 16, w: 153, h: 21 },
    { id: "hb-2", tag: "input", inputType: "tel", slotName: "custtel", containerId: "hb-form", label: "", x: 82.86, y: 53, w: 153, h: 21 },
    { id: "hb-3", tag: "input", inputType: "email", slotName: "custemail", containerId: "hb-form", label: "", x: 111.97, y: 90, w: 153, h: 21 },
    { id: "hb-4", tag: "input", inputType: "radio", slotName: "size", containerId: "hb-form", label: "Small", x: 29, y: 169.59, w: 13, h: 13 },
    { id: "hb-5", tag: "input", inputType: "radio", slotName: "size", containerId: "hb-form", label: "Medium", x: 29, y: 203.59, w: 13, h: 13 },
    { id: "hb-6", tag: "input", inputType: "radio", slotName: "size", containerId: "hb-form", label: "Large", x: 29, y: 237.59, w: 13, h: 13 },
    {
      id: "hb-7",
      tag: "input",
      inputType: "checkbox",
      slotName: "topping",
      containerId: "hb-form",
      label: "Bacon",
      x: 29,
      y: 318.19,
      w: 13,
      h: 13,
      onClickEffect: { addTexts: ["topping_checked:bacon"] },
    },
    { id: "hb-8", tag: "input", inputType: "checkbox", slotName: "topping", containerId: "hb-form", label: "Extra Cheese", x: 29, y: 352.19, w: 13, h: 13 },
    { id: "hb-9", tag: "input", inputType: "checkbox", slotName: "topping", containerId: "hb-form", label: "Onion", x: 29, y: 386.19, w: 13, h: 13 },
    { id: "hb-10", tag: "input", inputType: "checkbox", slotName: "topping", containerId: "hb-form", label: "Mushroom", x: 29, y: 420.19, w: 13, h: 13 },
    { id: "hb-11", tag: "input", inputType: "time", slotName: "delivery", containerId: "hb-form", label: "", x: 156, y: 498.19, w: 112, h: 23 },
    { id: "hb-12", tag: "textarea", inputType: "", slotName: "comments", containerId: "hb-form", label: "", x: 148, y: 538.19, w: 182, h: 36 },
    {
      id: "hb-13",
      tag: "button",
      containerId: "hb-form",
      label: "Submit order",
      x: 8,
      y: 594.19,
      w: 98,
      h: 21,
      onClickEffect: { addTexts: ["order_submitted:ok"] },
    },
  ];
}

test("v2.2-1 (RW-4): exact 13-element httpbin form flips Top-1 slot winner purely from slotRole (principal vs rich_content) on identical State", () => {
  assert.equal(existsSync(join(CHIPS_DIR, "op-slot-bind.nnbin")), true, "op-slot-bind.nnbin must exist");
  const sb = makeSandbox("rw4-flip");
  try {
    const url = writeViewportFixture(sb.dir, "httpbin-form", {
      vw: 1280,
      vh: 800,
      nodes: httpbinFormsPostNodes(),
    });

    const goalPrincipal = {
      profileId: "iso-rw4-a",
      url,
      maxSteps: 6,
      conditions: [
        {
          id: "role_only_principal",
          kind: "fill_slot",
          slotRole: "principal",
          expectedValue: "Ada Lovelace",
          required: true,
        },
      ],
    };
    const resA = runCli(sb, [
      "run",
      "--db-path",
      sb.dbPath,
      "--chips-dir",
      CHIPS_DIR,
      "--goal",
      JSON.stringify(goalPrincipal),
    ]);
    assert.equal(resA.status, 0, `principal run failed: ${resA.stderr || resA.stdout}`);
    const outA = JSON.parse(resA.stdout);
    assert.equal(outA.status, "Achieved");

    const goalRich = {
      profileId: "iso-rw4-b",
      url,
      maxSteps: 6,
      conditions: [
        {
          id: "role_only_rich",
          kind: "fill_slot",
          slotRole: "rich_content",
          expectedValue: "Ring bell twice at side gate",
          required: true,
        },
      ],
    };
    const resB = runCli(sb, [
      "run",
      "--db-path",
      sb.dbPath,
      "--chips-dir",
      CHIPS_DIR,
      "--goal",
      JSON.stringify(goalRich),
    ]);
    assert.equal(resB.status, 0, `rich_content run failed: ${resB.stderr || resB.stdout}`);
    const outB = JSON.parse(resB.stdout);
    assert.equal(outB.status, "Achieved");

    const trA = JSON.parse(runCli(sb, ["trace", "--db-path", sb.dbPath, "--run-id", outA.runId]).stdout);
    const trB = JSON.parse(runCli(sb, ["trace", "--db-path", sb.dbPath, "--run-id", outB.runId]).stdout);

    const s0A = trA.steps[0];
    const s0B = trB.steps[0];
    assert.equal(s0A.op, "MOUSE_CLICK_AT");
    assert.equal(s0B.op, "MOUSE_CLICK_AT");
    assert.equal(s0A.scoringChip, "op-slot-bind");
    assert.equal(s0B.scoringChip, "op-slot-bind");
    assert.equal(s0A.legalCount, 4, "custname, custtel, custemail, comments must all be open legal candidates");
    assert.equal(s0B.legalCount, 4, "same State must expose identical 4 legal slot candidates");
    assert.notEqual(
      s0A.targetElemKey,
      s0B.targetElemKey,
      "FiLM conditioning must flip Top-1 element between principal and rich_content on identical State",
    );

    const tagSql = (rid, ek) =>
      spawnSync(
        "sqlite3",
        [
          sb.dbPath,
          `SELECT tag || ':' || target_slot_name FROM viewport_elements WHERE frame_id = (SELECT frame_id FROM decision_steps WHERE run_id='${rid}' AND step_idx=0) AND elem_key='${ek}';`,
        ],
        { encoding: "utf8" },
      ).stdout.trim();
    const chosenTargetA = tagSql(outA.runId, s0A.targetElemKey);
    const chosenTargetB = tagSql(outB.runId, s0B.targetElemKey);
    assert.match(chosenTargetA, /^input:(custname|custemail)$/);
    assert.equal(chosenTargetB, "textarea:comments");
  } finally {
    sb.cleanup();
  }
});

test("v2.2-2 (RW-4 B): checkbox control recognition + textarea fill + deferred commit_trigger submit execute in strict prerequisite order", () => {
  const sb = makeSandbox("rw4b-checkbox");
  try {
    const actionLogPath = join(sb.dir, "rw4b-actions.jsonl");
    const url = writeViewportFixture(sb.dir, "httpbin-checkbox", {
      vw: 1280,
      vh: 800,
      actionLogPath,
      nodes: httpbinFormsPostNodes(),
    });
    const goal = {
      profileId: "iso-rw4b",
      url,
      maxSteps: 10,
      conditions: [
        {
          id: "fill_note",
          kind: "fill_slot",
          slotName: "comments",
          slotRole: "rich_content",
          expectedValue: "Deliver to side gate",
          required: true,
        },
        {
          id: "check_bacon",
          kind: "click_target",
          slotRole: "consent_toggle",
          expectedValue: "Bacon",
          required: true,
        },
        {
          id: "submit_form",
          kind: "click_target",
          slotRole: "commit_trigger",
          expectedValue: "Submit order",
          required: true,
        },
      ],
    };
    const res = runCli(sb, [
      "run",
      "--db-path",
      sb.dbPath,
      "--chips-dir",
      CHIPS_DIR,
      "--goal",
      JSON.stringify(goal),
    ]);
    assert.equal(res.status, 0, `RW-4B failed: ${res.stderr || res.stdout}`);
    const out = JSON.parse(res.stdout);
    assert.equal(out.status, "Achieved");

    const tr = JSON.parse(runCli(sb, ["trace", "--db-path", sb.dbPath, "--run-id", out.runId]).stdout);
    const labelOfElem = (ek) =>
      spawnSync(
        "sqlite3",
        [sb.dbPath, `SELECT visible_label || '|' || role || '|' || surface_kind FROM viewport_elements WHERE frame_id IN (SELECT frame_id FROM viewport_frames WHERE run_id='${out.runId}') AND elem_key='${ek}' LIMIT 1;`],
        { encoding: "utf8" },
      ).stdout.trim();
    const baconStepIdx = tr.steps.findIndex(
      (s) => s.op === "MOUSE_CLICK_AT" && labelOfElem(s.targetElemKey) === "Bacon|checkbox|control",
    );
    const typeStepIdx = tr.steps.findIndex((s) => s.op === "KEY_TYPE_TEXT" && s.echoMatched === true);
    const submitStepIdx = tr.steps.findIndex(
      (s) => s.op === "MOUSE_CLICK_AT" && labelOfElem(s.targetElemKey).startsWith("Submit order|"),
    );
    assert.ok(baconStepIdx >= 0, "checkbox 'Bacon' must be recognized as role=checkbox surface_kind=control and clicked");
    assert.ok(typeStepIdx >= 0, "comments textarea must be filled");
    assert.ok(
      submitStepIdx > baconStepIdx && submitStepIdx > typeStepIdx,
      "Submit order must fire strictly after prerequisites",
    );
  } finally {
    sb.cleanup();
  }
});

test("v2.2-3 (RW-3): same-tab feed card drill advances docEpoch, harvests 0-comment detail header, and restores scroll anchor via NAV_BACK", () => {
  const sb = makeSandbox("rw3-sametab");
  try {
    const url = writeViewportFixture(sb.dir, "hn-feed", {
      vw: 1280,
      vh: 800,
      initialScrollY: 312,
      nodes: [
        {
          id: "filler-bottom",
          tag: "div",
          label: "Footer anchor spacer",
          x: 20,
          y: 1680,
          w: 600,
          h: 40,
        },
        {
          id: "card-1",
          tag: "tr",
          surfaceKind: "item",
          itemKey: "card:42900001",
          label: "Show HN: Pure Viewport Rust Engine",
          containerId: "c-42900001",
          containerText: "Show HN: Pure Viewport Rust Engine 0 comments",
          x: 24,
          y: 360,
          w: 820,
          h: 32,
        },
        {
          id: "discuss-1",
          tag: "a",
          role: "link",
          surfaceKind: "control",
          slotName: "drill:card:42900001",
          label: "discuss",
          containerId: "c-42900001",
          containerText: "Show HN: Pure Viewport Rust Engine discuss",
          x: 180,
          y: 396,
          w: 90,
          h: 22,
          onClickEffect: {
            openSameTabPage: {
              url: `${LOOPBACK_ORIGIN}/item?id=42900001`,
              nodes: [
                {
                  id: "detail-header-1",
                  tag: "tr",
                  surfaceKind: "item",
                  itemKey: "detail:42900001:42900001",
                  label: "Show HN: Pure Viewport Rust Engine",
                  x: 24,
                  y: 28,
                  w: 820,
                  h: 34,
                },
              ],
            },
          },
        },
      ],
    });

    const cruiseGoal = {
      goalKind: "feed_cruise",
      profileId: "iso-rw3",
      sourceFamily: "browser:feed_cruise",
      url,
      maxSteps: 16,
      allowNavBack: true,
      ssrfGuard: true,
      allowLoopbackFixture: true,
      cruiseSpec: {
        cards: 1,
        drillTop: 1,
        filter: "",
        maxSlides: 1,
        commentsTop: 2,
      },
      conditions: [
        { id: "harvest_cards", kind: "extract_items", targetCount: 1, required: true },
        { id: "drill_top_cards", kind: "drill_cards", slotName: "feed_card", targetCount: 1, required: true },
      ],
    };
    const res = runCli(sb, [
      "run",
      "--db-path",
      sb.dbPath,
      "--chips-dir",
      CHIPS_DIR,
      "--goal",
      JSON.stringify(cruiseGoal),
    ]);
    assert.equal(res.status, 0, `RW-3 same-tab feed-cruise failed: ${res.stderr || res.stdout}`);
    const out = JSON.parse(res.stdout);
    assert.equal(out.status, "Achieved");

    const drillRow = spawnSync(
      "sqlite3",
      [
        sb.dbPath,
        `SELECT layer_kind || '|' || anchor_restored || '|' || CAST(entry_anchor_scroll_y AS INT) || '|' || CAST(exit_scroll_y AS INT) || '|' || detail_keys_json FROM feed_cruise_drills WHERE run_id='${out.runId}';`,
      ],
      { encoding: "utf8" },
    ).stdout.trim();
    assert.equal(drillRow, 'same_tab_detail|1|312|312|["detail:42900001:42900001"]');
  } finally {
    sb.cleanup();
  }
});

test("v2.2-4 (RW-FW): immediate post-run incompleteSteps never exceeds incompleteCap (32) while retaining active run trace and 100% labeledSteps", () => {
  const sb = makeSandbox("rwfw-cap");
  try {
    const init = runCli(sb, ["flywheel", "tick", "--db-path", sb.dbPath, "--model-path", sb.modelPath]);
    assert.equal(init.status, 0, init.stderr || init.stdout);

    // Seed 32 incomplete steps attached to Achieved episodes (exact Round-2 host baseline) + 8 labeled steps
    const sql = [];
    sql.push(
      `INSERT INTO episodes (run_id, profile_id, goal_kind, goal_json, source_family, split_bucket, status, stop_reason, bound_model_digest, max_steps, step_count, observation_complete, created_at_ms, updated_at_ms) VALUES ('run-old-achieved','iso-fw','browser_goal','{}','fam:ok','train','Achieved','STOP_ACHIEVED','seed',40,40,1,1700000000000,1700000000100);`,
    );
    for (let i = 0; i < 32; i += 1) {
      sql.push(
        `INSERT INTO decision_steps (run_id, step_idx, frame_id, source_family, split_bucket, is_anchor, bound_model_digest, chosen_idx, chosen_op, chosen_elem_key, candidates_json, gold_idx, label_status, label_reason) VALUES ('run-old-achieved', ${i}, 1, 'fam:ok', 'train', 0, 'seed', 0, 'WAIT_VISUAL_SETTLE', '', '[]', -1, 'incomplete', 'NO_CAUSAL_PROGRESS_WITNESS');`,
      );
    }
    for (let j = 0; j < 8; j += 1) {
      sql.push(
        `INSERT INTO decision_steps (run_id, step_idx, frame_id, source_family, split_bucket, is_anchor, bound_model_digest, chosen_idx, chosen_op, chosen_elem_key, candidates_json, gold_idx, label_status, label_reason) VALUES ('run-old-achieved', ${100 + j}, 1, 'fam:ok', 'train', 0, 'seed', 0, 'EXTRACT_VIEWPORT_BATCH', '', '[]', 0, 'labeled', 'required_progress_verified');`,
      );
    }
    const seedRes = spawnSync("sqlite3", [sb.dbPath, sql.join("\n")], { encoding: "utf8" });
    assert.equal(seedRes.status, 0, seedRes.stderr);

    const beforeFw = JSON.parse(
      runCli(sb, ["flywheel", "status", "--db-path", sb.dbPath, "--model-path", sb.modelPath]).stdout,
    );
    assert.equal(beforeFw.incompleteSteps, 32);

    // Run a failing goal (target text absent -> Unachievable RC=3) and check flywheel status IMMEDIATELY without manual compact
    const failUrl = writeViewportFixture(sb.dir, "missing-target", {
      vw: 1280,
      vh: 800,
      nodes: [{ id: "only-text", tag: "div", label: "Static placeholder", x: 40, y: 40, w: 300, h: 30 }],
    });
    const failRun = runCli(sb, [
      "run",
      "--db-path",
      sb.dbPath,
      "--goal",
      JSON.stringify({
        profileId: "iso-fw-fail",
        url: failUrl,
        maxSteps: 4,
        conditions: [{ kind: "reach_text", expectedValue: "NEVER_PRESENT_TOKEN_XYZ", required: true }],
      }),
    ]);
    assert.equal(failRun.status, 3, `expected RC=3 Unachievable: ${failRun.stdout}`);
    const failOut = JSON.parse(failRun.stdout);

    const fwStatus = JSON.parse(
      runCli(sb, ["flywheel", "status", "--db-path", sb.dbPath, "--model-path", sb.modelPath]).stdout,
    );
    assert.ok(
      fwStatus.incompleteSteps <= fwStatus.incompleteCap,
      `incompleteSteps (${fwStatus.incompleteSteps}) must never exceed incompleteCap (${fwStatus.incompleteCap}) immediately after run`,
    );
    assert.equal(fwStatus.incompleteSteps, 32);
    assert.equal(fwStatus.labeledSteps, beforeFw.labeledSteps, "100% of labeledSteps must remain intact");

    // And the newly finished run's own trace steps must still be preserved for immediate inspection!
    const failTrace = JSON.parse(
      runCli(sb, ["trace", "--db-path", sb.dbPath, "--run-id", failOut.runId]).stdout,
    );
    assert.ok(failTrace.steps.length >= 1, "active run trace steps must be retained within the 32 cap");
  } finally {
    sb.cleanup();
  }
});

test("v2.2-5: repo-local .agents/skills/nn-browser/SKILL.md matches docs/skills/nn-browser/SKILL.md and frozen boundaries remain untouched", () => {
  const sha = (rel) => createHash("sha256").update(readFileSync(join(REPO_ROOT, rel))).digest("hex");
  assert.equal(
    sha(".agents/skills/nn-browser/SKILL.md"),
    sha("docs/skills/nn-browser/SKILL.md"),
    "in-repo .agents skill and docs/skills canonical copy must be byte-identical",
  );
  assert.equal(
    sha("application/browser-runner/search-routes.mjs"),
    "cc2a8d9adf0c88aae2ee62521dba610cac4daa03f23b5d31855785feba78d0b8",
    "frozen search-routes.mjs must remain untouched",
  );

  const sb = makeSandbox("verify-trunk");
  try {
    const vf = JSON.parse(runCli(sb, ["verify-features", "--db-path", sb.dbPath, "--model-path", sb.modelPath]).stdout);
    assert.equal(vf.collisionCount, 0);
    const br = JSON.parse(runCli(sb, ["behavior-report", "--model-path", sb.modelPath]).stdout);
    assert.equal(br.rowCount ?? br.rows?.length, 56);
  } finally {
    sb.cleanup();
  }
});
