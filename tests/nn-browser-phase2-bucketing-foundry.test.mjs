import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { promisify } from "node:util";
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
const FOUNDRY_ROOT = "/Volumes/Intel/nn-browser-foundry";
const CHIPS = [
  "op-slot-bind",
  "op-trigger-actuate",
  "op-card-disambig",
  "op-stack-and-phase",
];

function makeSandbox(label) {
  const dir = mkdtempSync(join(tmpdir(), `nn-browser-p2-${label}-`));
  const nnHome = join(dir, "nn-home");
  const chipsDir = join(nnHome, "chips", "nn-browser");
  const dbPath = join(nnHome, "nn_browser_state.sqlite3");
  mkdirSync(chipsDir, { recursive: true });
  return {
    dir,
    nnHome,
    chipsDir,
    dbPath,
    env: {
      PATH: process.env.PATH,
      HOME: dir,
      NN_NODE_HOME: nnHome,
      NN_BROWSER_BACKEND: "http-viewport",
      NN_BROWSER_PLAYWRIGHT:
        process.env.NN_BROWSER_PLAYWRIGHT || "/opt/homebrew/lib/node_modules/playwright",
    },
    cleanup() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function sha256File(p) {
  return createHash("sha256").update(readFileSync(p)).digest("hex");
}

function run(sb, args, extraEnv = {}) {
  return spawnSync(NN_BROWSER_BIN, args, {
    cwd: REPO_ROOT,
    encoding: "utf8",
    env: { ...sb.env, ...extraEnv },
  });
}

test("Phase 2.1: --version emits chipSources + per-chip SHA-256 with local_chips > explicit_chips > embedded_fallback and fail-closed on corrupt chip", () => {
  const sb = makeSandbox("chips-obs");
  try {
    // 1. Empty default chips dir -> embedded_fallback
    const emptyRes = run(sb, ["--version"]);
    assert.equal(emptyRes.status, 0, emptyRes.stderr || emptyRes.stdout);
    const emptyBody = JSON.parse(emptyRes.stdout.trim());
    assert.equal(emptyBody.ok, true);
    assert.equal(emptyBody.chipsEnabled, true);
    assert.equal(emptyBody.chipsLoadedCount, 0);
    for (const op of CHIPS) {
      assert.equal(emptyBody.chipSources[op].source, "embedded_fallback");
      assert.equal(emptyBody.chipDigests[op], null);
    }

    // 2. Sync all 4 blessed chips + calib sidecars into default ~/.nn-node/chips/nn-browser
    const syncRes = run(sb, [
      "chips",
      "sync",
      "--foundry-dir",
      FOUNDRY_ROOT,
      "--chips-dir",
      sb.chipsDir,
    ]);
    assert.equal(syncRes.status, 0, syncRes.stderr || syncRes.stdout);
    const expectedShas = {};
    for (const op of CHIPS) {
      expectedShas[op] = sha256File(join(sb.chipsDir, `${op}.nnbin`));
    }

    const localRes = run(sb, ["--version"]);
    assert.equal(localRes.status, 0, localRes.stderr || localRes.stdout);
    const localBody = JSON.parse(localRes.stdout.trim());
    assert.equal(localBody.ok, true);
    assert.equal(localBody.chipsLoadedCount, 4);
    for (const op of CHIPS) {
      assert.equal(localBody.chipSources[op].source, "local_chips");
      assert.equal(localBody.chipSources[op].sha256, expectedShas[op]);
      assert.equal(localBody.chipDigests[op], expectedShas[op]);
      assert.equal(localBody.chipSources[op].calibLoaded, true);
      assert.equal(localBody.chipSources[op].formatVersion, 2);
    }

    // 3. Explicit --chips-dir override reports explicit_chips
    const altDir = join(sb.dir, "explicit-chips");
    mkdirSync(altDir, { recursive: true });
    copyFileSync(join(sb.chipsDir, "op-slot-bind.nnbin"), join(altDir, "op-slot-bind.nnbin"));
    const expRes = run(sb, ["--version", "--chips-dir", altDir]);
    assert.equal(expRes.status, 0, expRes.stderr || expRes.stdout);
    const expBody = JSON.parse(expRes.stdout.trim());
    assert.equal(expBody.chipSources["op-slot-bind"].source, "explicit_chips");
    assert.equal(expBody.chipDigests["op-slot-bind"], expectedShas["op-slot-bind"]);
    assert.equal(expBody.chipSources["op-card-disambig"].source, "missing_explicit");

    // 4. `chips status` reports exact source, sha256, and handles both calib schemas
    const statusRes = run(sb, ["chips", "status", "--chips-dir", sb.chipsDir]);
    assert.equal(statusRes.status, 0, statusRes.stderr || statusRes.stdout);
    const statusBody = JSON.parse(statusRes.stdout.trim());
    assert.equal(statusBody.installedCount, 4);
    for (const row of statusBody.chips) {
      assert.equal(row.installed, true);
      assert.equal(row.source, "local_chips");
      assert.equal(row.sha256, expectedShas[row.operatorId]);
      assert.equal(row.calibLoaded, true);
    }

    // 5. Corrupt chip fails closed in --version
    writeFileSync(join(altDir, "op-slot-bind.nnbin"), "not-an-nnbin");
    const badRes = run(sb, ["--version", "--chips-dir", altDir]);
    assert.equal(badRes.status, 1);
    const badBody = JSON.parse(badRes.stdout.trim());
    assert.equal(badBody.ok, false);
    assert.equal(badBody.errorCode, "CHIP_BUNDLE_INVALID");
  } finally {
    sb.cleanup();
  }
});

test("Phase 2.2: Episode telemetry stamps chipSources + chipDigests and new runs stratify by layout_family_hash", async () => {
  const sb = makeSandbox("telemetry-layout");
  const server = createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><body><h1>Ready ${req.url}</h1></body>`);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    for (const op of CHIPS) {
      copyFileSync(
        join(FOUNDRY_ROOT, "operators", op, "releases", `${op}.blessed.nnbin`),
        join(sb.chipsDir, `${op}.nnbin`),
      );
    }
    const port = server.address().port;
    const expectedSha = sha256File(join(sb.chipsDir, "op-slot-bind.nnbin"));
    const goal = {
      url: `http://127.0.0.1:${port}/article/42`,
      profileId: "iso-p2-obs",
      conditions: [{ id: "r1", kind: "reach_text", expectedValue: "Ready /article/42" }],
    };
    const { stdout } = await promisify(execFile)(
      NN_BROWSER_BIN,
      ["run", "--goal", JSON.stringify(goal)],
      { cwd: REPO_ROOT, env: sb.env, timeout: 45000 },
    );
    const body = JSON.parse(stdout.trim());
    assert.equal(body.telemetry.chipSources["op-slot-bind"].source, "local_chips");
    assert.equal(body.telemetry.chipDigests["op-slot-bind"], expectedSha);

    const row = execFileSync(
      "sqlite3",
      [sb.dbPath, "SELECT source_family, layout_family_hash, split_bucket FROM episodes LIMIT 1;"],
      { encoding: "utf8" },
    ).trim();
    const [fam, lh, bucket] = row.split("|");
    assert.ok(fam.startsWith("layout:"), `expected layout: family, got ${fam}`);
    assert.equal(lh.length, 16);
    assert.ok(["train", "dev", "verification"].includes(bucket), `bad bucket ${bucket}`);
  } finally {
    await new Promise((r) => server.close(r));
    sb.cleanup();
  }
});

test("Phase 2.3: flywheel rebucket ends browser:default_family deadlock and is idempotent", () => {
  const sb = makeSandbox("rebucket");
  try {
    // Seed schema via flywheel status
    const init = run(sb, ["flywheel", "status", "--db-path", sb.dbPath]);
    assert.equal(init.status, 0, init.stderr || init.stdout);

    // Insert 45 legacy browser:default_family rows all pinned to train
    const sqlParts = [];
    for (let i = 0; i < 45; i += 1) {
      const rid = `legacy-${i}`;
      const goalJson = JSON.stringify({ url: `https://site-${i}.example/item/${i}` }).replace(/'/g, "''");
      sqlParts.push(
        `INSERT INTO episodes (run_id, profile_id, source_family, split_bucket, goal_kind, goal_json, status, stop_reason, bound_model_digest, max_steps, step_count, created_at_ms, updated_at_ms) VALUES ('${rid}', 'iso-leg', 'browser:default_family', 'train', 'page_read', '${goalJson}', 'Achieved', 'GOAL_ACHIEVED', 'seed', 10, 1, ${1000 + i}, ${1000 + i});`,
        `INSERT INTO viewport_frames (run_id, step_idx, doc_epoch, frame_rev, vw, vh, scroll_x, scroll_y, max_scroll_y, created_at_ms) VALUES ('${rid}', 0, 1, 1, 1280, 800, 0, 0, 0, ${1000 + i});`,
        `INSERT INTO decision_steps (run_id, step_idx, frame_id, source_family, split_bucket, is_anchor, bound_model_digest, chosen_idx, chosen_op, chosen_elem_key, candidates_json, gold_idx, label_status, label_reason) VALUES ('${rid}', 0, last_insert_rowid(), 'browser:default_family', 'train', 0, 'seed', 0, 'EXTRACT_VIEWPORT_BATCH', '', '[]', 0, 'labeled', 'required_progress_verified');`,
      );
    }
    execFileSync("sqlite3", [sb.dbPath, sqlParts.join("\n")]);

    const dry = JSON.parse(run(sb, ["flywheel", "rebucket", "--db-path", sb.dbPath, "--dry-run"]).stdout);
    assert.equal(dry.ok, true);
    assert.equal(dry.dryRun, true);
    assert.equal(dry.episodesUpdated, 45);
    assert.ok(dry.nonAnchorSteps.verification > 0, `expected verification > 0, got ${JSON.stringify(dry)}`);

    const applied = JSON.parse(run(sb, ["flywheel", "rebucket", "--db-path", sb.dbPath]).stdout);
    assert.equal(applied.ok, true);
    assert.equal(applied.episodesUpdated, 45);
    assert.ok(applied.nonAnchorSteps.train > 0);
    assert.ok(applied.nonAnchorSteps.dev > 0);
    assert.ok(applied.nonAnchorSteps.verification > 0);

    const again = JSON.parse(run(sb, ["flywheel", "rebucket", "--db-path", sb.dbPath]).stdout);
    assert.equal(again.episodesUpdated, 0);
    assert.equal(again.stepsUpdated, 0);
  } finally {
    sb.cleanup();
  }
});

test("Phase 2.4: foundry harvest supports --db/--foundry aliases, exports RecoveryWitness + teacher-escalated steps, and --counterfactual synthesizes alt-card pairs", () => {
  const sb = makeSandbox("foundry-harvest");
  try {
    const tmpFoundry = join(sb.dir, "foundry");
    const init = run(sb, ["flywheel", "status", "--db-path", sb.dbPath]);
    assert.equal(init.status, 0, init.stderr || init.stdout);

    const zeros = Array(64).fill(0).join(",");
    const candsJson = JSON.stringify([
      { op: "MOUSE_CLICK_AT", elem: "open_a", gate: true, features: Array(64).fill(0) },
      { op: "MOUSE_CLICK_AT", elem: "open_b", gate: true, features: Array(64).fill(0) },
    ]).replace(/'/g, "''");
    assert.ok(zeros.length > 0);

    execFileSync("sqlite3", [
      sb.dbPath,
      `
      INSERT INTO episodes (run_id, profile_id, source_family, layout_family_hash, split_bucket, goal_kind, goal_json, status, stop_reason, bound_model_digest, max_steps, step_count, observation_complete, created_at_ms, updated_at_ms)
        VALUES ('run-p2-hw', 'iso-hw', 'layout:abcdef0123456789', 'abcdef0123456789', 'train', 'browser_goal', '{"url":"https://cards.example/list"}', 'Achieved', 'GOAL_ACHIEVED', 'seed', 12, 1, 1, 1700000000000, 1700000001000);
      INSERT INTO viewport_frames (run_id, step_idx, doc_epoch, frame_rev, vw, vh, scroll_x, scroll_y, max_scroll_y, has_blocking_modal, created_at_ms)
        VALUES ('run-p2-hw', 0, 1, 1, 1280, 800, 0, 0, 1200, 1, 1700000000000);
      INSERT INTO recovery_witnesses (frame_id, witness_json) VALUES (1, '{"kind":"modal_closed"}');
      INSERT INTO viewport_elements (frame_id, run_id, elem_key, container_elem_key, tag, role, surface_kind, exposure_state, enabled, editable, clipped_x, clipped_y, clipped_w, clipped_h, hit_x, hit_y, effective_opacity, visible_label)
        VALUES (1, 'run-p2-hw', 'open_a', 'card_1', 'button', 'button', 'control', 'exposed', 1, 0, 100, 120, 120, 40, 160, 140, 1.0, 'Open');
      INSERT INTO viewport_elements (frame_id, run_id, elem_key, container_elem_key, tag, role, surface_kind, exposure_state, enabled, editable, clipped_x, clipped_y, clipped_w, clipped_h, hit_x, hit_y, effective_opacity, visible_label)
        VALUES (1, 'run-p2-hw', 'open_b', 'card_2', 'button', 'button', 'control', 'exposed', 1, 0, 100, 260, 120, 40, 160, 280, 1.0, 'Open');
      INSERT INTO decision_steps (run_id, step_idx, frame_id, source_family, layout_family_hash, split_bucket, is_anchor, bound_model_digest, chosen_idx, chosen_op, chosen_elem_key, candidates_json, gold_idx, label_status, label_reason)
        VALUES ('run-p2-hw', 0, 1, 'layout:abcdef0123456789', 'abcdef0123456789', 'train', 0, 'teacher_ok:op-card-disambig:deadbeef', 0, 'MOUSE_CLICK_AT', 'open_a', '${candsJson}', 0, 'labeled', 'required_progress_verified');
      INSERT INTO receipts (run_id, step_idx, before_frame_id, after_frame_id, chosen_op, target_elem_key, actuation_status, no_effect)
        VALUES ('run-p2-hw', 0, 1, 1, 'MOUSE_CLICK_AT', 'open_a', 'executed', 0);
      INSERT INTO decision_progress (decision_id, receipt_id, progressed, sub_progress_reason)
        VALUES (1, 1, 1, 'modal_closed');
      `,
    ]);

    const res = run(sb, [
      "foundry",
      "harvest",
      "--db",
      sb.dbPath,
      "--foundry",
      tmpFoundry,
      "--counterfactual",
    ]);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    const body = JSON.parse(res.stdout.trim());
    assert.equal(body.ok, true);
    assert.equal(body.positiveStepsWritten, 1);
    assert.equal(body.recoveryWitnessStepsWritten, 1);
    assert.equal(body.teacherEscalatedStepsWritten, 1);
    assert.ok(body.amplify.amplifiedGroupsWritten >= 2);
    assert.ok(body.amplify.counterfactualFlipsSynthesized >= 1);

    const ampPath = join(
      tmpFoundry,
      "operators/op-card-disambig/02_daily_shards/amplified_counterfactual.jsonl",
    );
    const ampTxt = readFileSync(ampPath, "utf8");
    assert.ok(ampTxt.includes("cf-altcard0"));
    assert.ok(ampTxt.includes("cf-altcard1"));
    assert.equal(ampTxt.includes("cards.example"), false, "URL leaked into counterfactual shard");

    const dailyFiles = readdirSync(join(tmpFoundry, "operators/op-card-disambig/02_daily_shards"));
    const liveFile = dailyFiles.find((f) => f.endsWith("-live.jsonl"));
    assert.ok(liveFile);
    const liveTxt = readFileSync(
      join(tmpFoundry, "operators/op-card-disambig/02_daily_shards", liveFile),
      "utf8",
    );
    const row = JSON.parse(liveTxt.trim());
    assert.equal(row.has_recovery_witness, true);
    assert.equal(row.teacher_escalated, true);
    assert.equal(row.teacher_accepted, true);
    assert.equal(liveTxt.includes("cards.example"), false, "URL leaked into live shard");
  } finally {
    sb.cleanup();
  }
});
