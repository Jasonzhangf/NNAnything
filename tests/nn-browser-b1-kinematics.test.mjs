import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  computeCognitiveDwellMs,
  createKinematicsRng,
  planDigraphKeystrokes,
  planFittsTrajectory,
  planInertialWheelPulses,
  resolveTimeScale,
  sampleOffCenterHitPoint,
} from "../application/browser-runner/kinematics.mjs";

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
  const dir = mkdtempSync(join(tmpdir(), `nn-browser-b1-${prefix}-`));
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

function writeFileViewportFixture(dir, name, specObj) {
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

function median(nums) {
  const sorted = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

test("B1.1 off-center 2D truncated Gaussian hit sampling & Fitts minimum-jerk kinematics invariants", () => {
  const rng = createKinematicsRng(20261231);
  const box = { x: 120, y: 240, w: 200, h: 52 };
  const samples = Array.from({ length: 50 }, () => sampleOffCenterHitPoint(box, rng));

  const uniqueNormPairs = new Set(samples.map((s) => `${s.normX},${s.normY}`));
  assert.equal(uniqueNormPairs.size, 50, "50 click samples must contain zero duplicate (normX, normY) pairs");
  assert.ok(
    samples.every((s) => !(s.normX === 0.5 && s.normY === 0.5)),
    "off-center sampler must eliminate dead-center (0.5, 0.5) robotic signature",
  );
  for (const s of samples) {
    assert.ok(s.normX >= 0.199 && s.normX <= 0.801, `normX out of 20% safe inset: ${s.normX}`);
    assert.ok(s.normY >= 0.199 && s.normY <= 0.801, `normY out of 20% safe inset: ${s.normY}`);
    assert.ok(s.x >= box.x + box.w * 0.19 && s.x <= box.x + box.w * 0.81);
    assert.ok(s.y >= box.y + box.h * 0.19 && s.y <= box.y + box.h * 0.81);
  }
  const meanNormX = samples.reduce((acc, s) => acc + s.normX, 0) / samples.length;
  const meanNormY = samples.reduce((acc, s) => acc + s.normY, 0) / samples.length;
  assert.ok(meanNormX > 0.38 && meanNormX < 0.54, `unexpected meanNormX=${meanNormX}`);
  assert.ok(meanNormY > 0.40 && meanNormY < 0.56, `unexpected meanNormY=${meanNormY}`);

  const nearDurations = [];
  const farDurations = [];
  for (let i = 0; i < 30; i += 1) {
    const near = planFittsTrajectory({ x: 100, y: 100 }, { x: 155, y: 120 }, 72, "SkimCruise", rng);
    const far = planFittsTrajectory({ x: 40, y: 40 }, { x: 860, y: 620 }, 16, "SkimCruise", rng);
    nearDurations.push(near.plannedMoveMs);
    farDurations.push(far.plannedMoveMs);
    assert.ok(near.peakToEndSpeedRatio > 1.25, `expected bell-shaped deceleration, got ${near.peakToEndSpeedRatio}`);
    assert.ok(far.peakToEndSpeedRatio > 1.25, `expected bell-shaped deceleration, got ${far.peakToEndSpeedRatio}`);
    assert.deepEqual(
      { x: far.points.at(-1).x, y: far.points.at(-1).y },
      { x: 860, y: 620 },
      "final trajectory point must land on exact sampled target coordinate",
    );
  }
  const meanNear = nearDurations.reduce((a, b) => a + b, 0) / nearDurations.length;
  const meanFar = farDurations.reduce((a, b) => a + b, 0) / farDurations.length;
  assert.ok(
    meanFar > meanNear * 1.75,
    `Fitts duration must scale with distance/width difficulty: far=${meanFar} vs near=${meanNear}`,
  );
});

test("B1.2 cognitive reading dwell, digraph keystroke cadence, 2D inertial wheel pulses & external timeScale lock", () => {
  const rng = createKinematicsRng(778899);
  const deepDense = Array.from({ length: 40 }, () => computeCognitiveDwellMs(2400, 4, "DeepRead", 1.0, rng));
  const deepSparse = Array.from({ length: 40 }, () => computeCognitiveDwellMs(40, 0, "DeepRead", 1.0, rng));
  const skimMed = Array.from({ length: 40 }, () => computeCognitiveDwellMs(600, 1, "SkimCruise", 1.0, rng));
  const edgeFast = Array.from({ length: 40 }, () => computeCognitiveDwellMs(600, 1, "FocusedEdge", 1.0, rng));
  const throttled = Array.from({ length: 40 }, () => computeCognitiveDwellMs(600, 1, "SkimCruise", 2.2, rng));

  assert.ok(median(deepDense) > median(deepSparse) * 1.5, "dense content must increase DeepRead dwell");
  assert.ok(median(deepSparse) > median(skimMed), "DeepRead floor must exceed SkimCruise median");
  assert.ok(median(skimMed) > median(edgeFast) * 3.5, "SkimCruise dwell must exceed FocusedEdge");
  assert.ok(median(throttled) > median(skimMed) * 1.8, "dwellMultiplier must scale cognitive dwell");

  const strokes = planDigraphKeystrokes("Hello, world! Alpha_2027", "CarefulForm", rng);
  assert.equal(strokes.map((s) => s.ch).join(""), "Hello, world! Alpha_2027");
  assert.ok(new Set(strokes.map((s) => s.delayMs)).size >= 10, "digraph delays must not be constant");

  const pulses = planInertialWheelPulses(320, 480, "SkimCruise", rng);
  assert.ok(pulses.length >= 8 && pulses.length <= 14);
  const sumDx = pulses.reduce((acc, p) => acc + p.dx, 0);
  const sumDy = pulses.reduce((acc, p) => acc + p.dy, 0);
  assert.ok(Math.abs(sumDx - 320) < 0.05, `expected sumDx=320, got ${sumDx}`);
  assert.ok(Math.abs(sumDy - 480) < 0.05, `expected sumDy=480, got ${sumDy}`);
  assert.ok(pulses[1].dy > pulses[0].dy, "second pulse must reflect finger flick ramp peak");
  assert.ok(pulses.at(-2).dy < pulses[1].dy * 0.55, "tail pulses must decay exponentially");

  assert.equal(resolveTimeScale("fixture_fast", false), 1.0, "external hosts must lock timeScale to 1.0");
  assert.equal(resolveTimeScale("auto", false), 1.0);
  assert.equal(resolveTimeScale("auto", true), 0.015);
  assert.equal(resolveTimeScale("human_realtime", true), 1.0);
});

test("B1.3 clear_then_type overwrites dirty pre-filled input and switches CarefulForm -> SkimCruise pacing", () => {
  const sb = makeSandbox("clear-then-type");
  try {
    const kinematicsLogPath = join(sb.dir, "kinematics.jsonl");
    const fixtureUrl = writeFileViewportFixture(sb.dir, "dirty-form", {
      vw: 1280,
      vh: 800,
      kinematicsLogPath,
      nodes: [
        {
          id: "handle-input",
          tag: "input",
          role: "textbox",
          inputType: "text",
          surfaceKind: "input",
          slotName: "username",
          label: "Account Handle",
          value: "stale_corrupted_draft",
          x: 160,
          y: 180,
          w: 280,
          h: 44,
        },
        {
          id: "save-btn",
          tag: "button",
          role: "button",
          surfaceKind: "control",
          label: "Save Handle",
          x: 470,
          y: 180,
          w: 150,
          h: 44,
          onClickEffect: { addTexts: ["Handle Updated Cleanly"] },
        },
      ],
    });

    const res = runNnBrowser(sb, [
      "run",
      "--run-id",
      "b1-dirty-input",
      "--db-path",
      sb.dbPath,
      "--model-path",
      sb.modelPath,
      "--goal",
      JSON.stringify({
        profileId: "iso-b1-form",
        url: fixtureUrl,
        sourceFamily: "train:b1_dirty_input",
        conditions: [
          { id: "fill_user", kind: "fill_slot", slotName: "username", expectedValue: "clean_agent_01" },
          { id: "click_save", kind: "click_target", expectedValue: "Save Handle" },
          { id: "done_txt", kind: "reach_text", expectedValue: "Handle Updated Cleanly" },
        ],
      }),
    ]);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    const trace = JSON.parse(res.stdout.trim());
    assert.equal(trace.status, "Achieved");
    assert.equal(trace.steps[0].op, "MOUSE_CLICK_AT");
    assert.equal(trace.steps[1].op, "KEY_TYPE_TEXT");
    assert.equal(trace.steps[1].echoMatched, true);
    assert.equal(trace.steps[2].op, "MOUSE_CLICK_AT");
    assert.equal(trace.steps[3].op, "STOP_ACHIEVED");

    const kLogs = readFileSync(kinematicsLogPath, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    assert.equal(kLogs.length, 3);
    assert.equal(kLogs[0].op, "MOUSE_CLICK_AT");
    assert.equal(kLogs[0].pacingProfile, "CarefulForm");
    assert.ok(!(kLogs[0].normX === 0.5 && kLogs[0].normY === 0.5));
    assert.ok(kLogs[0].peakToEndSpeedRatio > 1.25);

    assert.equal(kLogs[1].op, "KEY_TYPE_TEXT");
    assert.equal(kLogs[1].inputMode, "clear_then_type");
    assert.equal(kLogs[1].pacingProfile, "CarefulForm");
    assert.equal(kLogs[1].keystrokeCount, "clean_agent_01".length);

    // Once fill_slot is satisfied, PACING_PROFILE_RULES transitions to SkimCruise for post-fill navigation
    assert.equal(kLogs[2].op, "MOUSE_CLICK_AT");
    assert.equal(kLogs[2].pacingProfile, "SkimCruise");
  } finally {
    sb.cleanup();
  }
});

test("B1.4 2D horizontal carousel & modal inner container WHEEL_SCROLL reveal off-container targets when maxScrollY == 0", () => {
  const sb = makeSandbox("container-2d-scroll");
  try {
    // Case A: Horizontal carousel (scrollableAxes = "x") on a non-scrollable page (maxScrollY == 0)
    const carouselLogPath = join(sb.dir, "carousel-kinematics.jsonl");
    const carouselUrl = writeFileViewportFixture(sb.dir, "carousel", {
      vw: 1280,
      vh: 800,
      kinematicsLogPath: carouselLogPath,
      nodes: [
        {
          id: "hero-banner",
          tag: "h1",
          surfaceKind: "content",
          label: "Featured Gallery",
          x: 60,
          y: 40,
          w: 360,
          h: 44,
        },
        {
          id: "media-carousel",
          tag: "div",
          role: "region",
          surfaceKind: "content",
          label: "Media Carousel",
          scrollableAxes: "x",
          maxInnerScrollX: 600,
          x: 60,
          y: 120,
          w: 360,
          h: 180,
        },
        {
          id: "slide-hidden-cta",
          scrollParentId: "media-carousel",
          tag: "button",
          role: "button",
          surfaceKind: "control",
          label: "Claim Slide Reward",
          x: 520,
          y: 160,
          w: 160,
          h: 44,
          onClickEffect: { addTexts: ["Slide Reward Claimed"] },
        },
      ],
    });

    const resCarousel = runNnBrowser(sb, [
      "run",
      "--run-id",
      "b1-carousel-x",
      "--db-path",
      sb.dbPath,
      "--model-path",
      sb.modelPath,
      "--goal",
      JSON.stringify({
        profileId: "iso-b1-carousel",
        url: carouselUrl,
        sourceFamily: "verif:b1_horizontal_carousel",
        splitBucket: "verification",
        conditions: [
          { id: "c_claim", kind: "click_target", expectedValue: "Claim Slide Reward" },
          { id: "r_done", kind: "reach_text", expectedValue: "Slide Reward Claimed" },
        ],
      }),
    ]);
    assert.equal(resCarousel.status, 0, resCarousel.stderr || resCarousel.stdout);
    const traceCarousel = JSON.parse(resCarousel.stdout.trim());
    assert.equal(traceCarousel.status, "Achieved");
    assert.equal(traceCarousel.steps[0].op, "WHEEL_SCROLL");
    assert.ok(
      traceCarousel.steps[0].scrollDelta > 200,
      `expected horizontal container scrollDelta > 200, got ${traceCarousel.steps[0].scrollDelta}`,
    );
    assert.equal(traceCarousel.steps[1].op, "MOUSE_CLICK_AT");
    assert.equal(traceCarousel.steps[2].op, "STOP_ACHIEVED");

    const db = new DatabaseSync(sb.dbPath, { readOnly: true });
    try {
      const firstFrameId = traceCarousel.frames[0].frameId;
      const leaked = db
        .prepare("SELECT COUNT(*) AS cnt FROM viewport_elements WHERE frame_id = ? AND visible_label = 'Claim Slide Reward'")
        .get(firstFrameId);
      assert.equal(leaked.cnt, 0, "off-carousel child must not leak into frame 0");
      const axesRow = db
        .prepare("SELECT scrollable_axes FROM viewport_elements WHERE frame_id = ? AND visible_label = 'Media Carousel'")
        .get(firstFrameId);
      assert.equal(axesRow.scrollable_axes, "x");
    } finally {
      db.close();
    }

    // Case B: Vertical scrollable inner container inside an active blocking modal
    const modalUrl = writeFileViewportFixture(sb.dir, "modal-scroller", {
      vw: 1280,
      vh: 800,
      nodes: [
        {
          id: "modal-bg",
          tag: "dialog",
          isModalBackdrop: true,
          inModal: true,
          fixed: true,
          label: "",
          x: 0,
          y: 0,
          w: 1280,
          h: 800,
          z: 50,
        },
        {
          id: "terms-box",
          tag: "div",
          role: "region",
          surfaceKind: "content",
          inModal: true,
          fixed: true,
          label: "Service Agreement Scroll Box",
          scrollableAxes: "y",
          maxInnerScrollY: 480,
          x: 240,
          y: 140,
          w: 640,
          h: 240,
          z: 55,
        },
        {
          id: "accept-terms-btn",
          scrollParentId: "terms-box",
          tag: "button",
          role: "button",
          surfaceKind: "control",
          inModal: true,
          fixed: true,
          label: "Accept Agreement",
          x: 320,
          y: 470,
          w: 180,
          h: 44,
          z: 60,
          onClickEffect: { closeModal: true, addTexts: ["Agreement Accepted"] },
        },
      ],
    });

    const resModal = runNnBrowser(sb, [
      "run",
      "--run-id",
      "b1-modal-y",
      "--db-path",
      sb.dbPath,
      "--model-path",
      sb.modelPath,
      "--goal",
      JSON.stringify({
        profileId: "iso-b1-modal-scroll",
        url: modalUrl,
        sourceFamily: "verif:b1_modal_inner_scroll",
        splitBucket: "verification",
        conditions: [
          { id: "c_accept", kind: "click_target", expectedValue: "Accept Agreement" },
          { id: "r_accepted", kind: "reach_text", expectedValue: "Agreement Accepted" },
        ],
      }),
    ]);
    assert.equal(resModal.status, 0, resModal.stderr || resModal.stdout);
    const traceModal = JSON.parse(resModal.stdout.trim());
    assert.equal(traceModal.status, "Achieved");
    assert.equal(traceModal.steps[0].op, "WHEEL_SCROLL");
    assert.ok(traceModal.steps[0].scrollDelta > 150);
    assert.equal(traceModal.steps[1].op, "MOUSE_CLICK_AT");
    assert.equal(traceModal.steps[1].popupDelta, -1);
  } finally {
    sb.cleanup();
  }
});

test("B1.5 origin_pacing_ledger records risk backoff and enforces ORIGIN_RATE_COOLDOWN_ACTIVE per (profileId, origin)", () => {
  const sb = makeSandbox("origin-cooldown");
  try {
    const riskUrl = writeFileViewportFixture(sb.dir, "risk-hit", {
      vw: 1280,
      vh: 800,
      nodes: [
        { id: "risk-banner", tag: "div", label: "访问频次过高，请稍后再试", x: 100, y: 120, w: 360, h: 60 },
      ],
    });
    const cleanUrl = writeFileViewportFixture(sb.dir, "clean-page", {
      vw: 1280,
      vh: 800,
      nodes: [
        { id: "ready-banner", tag: "h1", label: "Dashboard Ready", x: 100, y: 120, w: 320, h: 48 },
      ],
    });

    const first = runNnBrowser(sb, [
      "run",
      "--run-id",
      "b1-risk-1",
      "--db-path",
      sb.dbPath,
      "--model-path",
      sb.modelPath,
      "--goal",
      JSON.stringify({
        profileId: "iso-rate-guarded",
        url: riskUrl,
        kinematicsMode: "human_realtime",
        conditions: [{ id: "r1", kind: "reach_text", expectedValue: "Dashboard Ready" }],
      }),
    ]);
    assert.equal(first.status, 3, first.stderr || first.stdout);
    const firstTrace = JSON.parse(first.stdout.trim());
    assert.equal(firstTrace.status, "PausedHuman");
    assert.equal(firstTrace.stopReason, "RISK_CONTROL_DETECTED");

    const db = new DatabaseSync(sb.dbPath, { readOnly: true });
    try {
      const ledger = db
        .prepare("SELECT soft_risk_score, cooldown_until_ms, window_1m_actions FROM origin_pacing_ledger WHERE profile_id = ? AND origin = ?")
        .get("iso-rate-guarded", LOOPBACK_ORIGIN);
      assert.ok(ledger, "origin_pacing_ledger row must exist after risk event");
      assert.equal(ledger.soft_risk_score, 1);
      assert.ok(ledger.cooldown_until_ms > Date.now() + 5000);
      assert.equal(ledger.window_1m_actions, 1);
    } finally {
      db.close();
    }

    // Immediate retry on the cooled-down (profileId, origin) is halted pre-driver with ORIGIN_RATE_COOLDOWN_ACTIVE
    const second = runNnBrowser(sb, [
      "run",
      "--run-id",
      "b1-risk-2",
      "--db-path",
      sb.dbPath,
      "--model-path",
      sb.modelPath,
      "--goal",
      JSON.stringify({
        profileId: "iso-rate-guarded",
        url: cleanUrl,
        kinematicsMode: "human_realtime",
        conditions: [{ id: "r1", kind: "reach_text", expectedValue: "Dashboard Ready" }],
      }),
    ]);
    assert.equal(second.status, 3, second.stderr || second.stdout);
    const secondTrace = JSON.parse(second.stdout.trim());
    assert.equal(secondTrace.status, "PausedHuman");
    assert.equal(secondTrace.stopReason, "ORIGIN_RATE_COOLDOWN_ACTIVE");
    assert.equal(secondTrace.framesCount, 0, "cooldown gate must refuse before opening browser page");

    // Different isolated profileId on the same origin is unaffected
    const otherProfile = runNnBrowser(sb, [
      "run",
      "--run-id",
      "b1-other-profile",
      "--db-path",
      sb.dbPath,
      "--model-path",
      sb.modelPath,
      "--goal",
      JSON.stringify({
        profileId: "iso-fresh-worker",
        url: cleanUrl,
        kinematicsMode: "human_realtime",
        conditions: [{ id: "r1", kind: "reach_text", expectedValue: "Dashboard Ready" }],
      }),
    ]);
    assert.equal(otherProfile.status, 0, otherProfile.stderr || otherProfile.stdout);
    assert.equal(JSON.parse(otherProfile.stdout.trim()).status, "Achieved");
  } finally {
    sb.cleanup();
  }
});

test("B1.6 embedded driver.mjs + kinematics.mjs self-materialize from binary cache without repo driver path", () => {
  const sb = makeSandbox("embedded-kinematics");
  try {
    const isolatedHome = join(sb.dir, "nn-home");
    const pageUrl = writeFileViewportFixture(sb.dir, "embedded-check", {
      vw: 960,
      vh: 640,
      nodes: [
        {
          id: "cta",
          tag: "button",
          role: "button",
          surfaceKind: "control",
          label: "Verify Embedded Kinematics",
          x: 120,
          y: 140,
          w: 240,
          h: 44,
          onClickEffect: { addTexts: ["Embedded Cache OK"] },
        },
      ],
    });
    const env = {
      ...process.env,
      NN_BROWSER_BACKEND: "http-viewport",
      NN_NODE_HOME: isolatedHome,
      NODE_OPTIONS: sb.nodeOptions,
    };
    delete env.NN_BROWSER_DRIVER;
    delete env.NN_BROWSER_DRIVER_PATH;

    const res = spawnSync(
      NN_BROWSER_BIN,
      [
        "run",
        "--db-path",
        sb.dbPath,
        "--model-path",
        sb.modelPath,
        "--goal",
        JSON.stringify({
          profileId: "iso-embedded",
          url: pageUrl,
          conditions: [
            { id: "c1", kind: "click_target", expectedValue: "Verify Embedded Kinematics" },
            { id: "r1", kind: "reach_text", expectedValue: "Embedded Cache OK" },
          ],
        }),
      ],
      { cwd: sb.dir, encoding: "utf8", env },
    );
    assert.equal(res.status, 0, res.stderr || res.stdout);
    const report = JSON.parse(res.stdout.trim());
    assert.equal(report.status, "Achieved");
    assert.equal(report.driverSource, "embedded_cached");
  } finally {
    sb.cleanup();
  }
});
