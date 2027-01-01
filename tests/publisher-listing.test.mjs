// Contract A publisher listing: behavioral coverage through the existing native public
// entry (`nn-browser run`) with the real Rust listing projection and extraction ledger.
//
// The observation frames are synthetic (no live DOM, no website, no profile change). The
// two bridges live in tests/fixtures/publisher-listing-observation.mjs:
//   - `observation-driver.mjs`: line-protocol frames consumed by the shipped native engine.
//   - `page-bridge-driver.mjs`: the real `application/browser-runner/driver.mjs` imported
//     verbatim over a synthetic page host, so the shipped listing operation PEP runs.
//
// Scope limits: this file proves source-level behavior of the retained signed binary and
// driver. It does not prove the facade translation of any installed copy.
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {createInterface} from "node:readline";
import {spawn, spawnSync} from "node:child_process";
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";

import {
  BROWSER_BIN,
  BROWSER_MODEL,
  ITHOME,
  LISTING_BLOCKER_KEYS,
  LISTING_READ_OPS,
  NON_LISTING_OPS,
  TECHCRUNCH,
  VERGE,
  bridgeEnv,
  listingGoal,
  makeSandbox,
  observationFrame,
  parseJson,
  sqlRows,
  writeObservationDriver,
  writePageBridgeDriver,
} from "./fixtures/publisher-listing-observation.mjs";

const ROOT_SHA256 = createHash("sha256").update(readFileSync(BROWSER_BIN)).digest("hex");
const WORK = mkdtempSync(join(tmpdir(), "publisher-listing-behavior-"));
const OBSERVATION_DRIVER = writeObservationDriver(WORK);
const PAGE_BRIDGE_DRIVER = writePageBridgeDriver(WORK);

process.on("exit", () => rmSync(WORK, {recursive: true, force: true}));

const TREND = `${TECHCRUNCH}2027/01/01/alpha-beta/`;
const ITHOME_ARTICLE = `${ITHOME}1/050/753.htm`;
const VERGE_ARTICLE = `${VERGE}tech/123456/alpha-beta`;

function listingRun(name, {frame, goal, driver = OBSERVATION_DRIVER, env = {}, args = []}) {
  const sandbox = makeSandbox(WORK, name);
  const log = join(sandbox.root, "driver-requests.jsonl");
  writeFileSync(log, "");
  const result = sandbox.run([
    "run",
    "--db-path", sandbox.dbPath,
    "--model-path", process.env.NN_LISTING_MODEL ?? BROWSER_MODEL,
    "--driver-path", driver,
    "--goal", JSON.stringify(goal),
    "--inline-items",
    ...args,
  ], bridgeEnv(sandbox, frame, goal.url, {NN_LISTING_LOG: log, ...env}));
  const report = parseJson(result.stdout, name);
  const requests = readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
  return {
    name,
    exit: result.status,
    stderr: result.stderr,
    report,
    requests,
    extractedItems: sqlRows(sandbox.dbPath, "select item_key, fields_json from extracted_items order by rowid"),
    elements: sqlRows(sandbox.dbPath,
      "select frame_id, elem_key, surface_kind, exposure_state, item_key from viewport_elements order by frame_id, elem_key"),
    goalLedger: sqlRows(sandbox.dbPath,
      "select cond_id, status, current_count from goal_ledger order by cond_row_id"),
    failures: sqlRows(sandbox.dbPath, "select phase, error_code from observation_failures"),
    episode: sqlRows(sandbox.dbPath, "select status, stop_reason from episodes").at(-1),
  };
}

function assertNothingPersisted(run) {
  assert.deepEqual(run.extractedItems, [], `${run.name}: no item may be persisted`);
  assert.ok(run.elements.length > 0, `${run.name}: the frame is still recorded as observation`);
  for (const row of run.elements) {
    assert.equal(row.item_key, "", `${run.name}: element ${row.elem_key} must not carry a listing identity`);
  }
  assert.ok(
    run.goalLedger.every(row => row.status !== "satisfied"),
    `${run.name}: goal ledger must stay unsatisfied`,
  );
}

test("Contract A publisher listing: fresh extraction is projected, witnessed and ledger-verified", async t => {
  for (const [home, article, label] of [
    [ITHOME, ITHOME_ARTICLE, "ithome"],
    [VERGE, VERGE_ARTICLE, "theverge"],
    [TECHCRUNCH, TREND, "techcrunch"],
  ]) {
    await t.test(`${label}: canonical article identity reaches the extraction ledger`, () => {
      const run = listingRun(`fresh-${label}`, {
        goal: listingGoal(home),
        frame: observationFrame(home, [{href: article, label: "Story 1"}]),
      });
      const listing = run.requests[0]?.listing;
      assert.deepEqual(listing?.ops, LISTING_READ_OPS, "the native engine sends the read-only op allow-list");
      assert.deepEqual(listing?.blockers, LISTING_BLOCKER_KEYS);
      assert.equal(run.exit, 0, `${run.name}\n${run.stderr}\n${run.report.status}`);
      assert.equal(run.report.status, "Achieved");
      assert.equal(run.report.stopReason, "GOAL_ACHIEVED");
      assert.equal(run.report.extractedItemsCount, 1);
      assert.equal(run.report.observationComplete, true);
      assert.deepEqual(run.report.steps.map(step => step.op), ["EXTRACT_VIEWPORT_BATCH", "STOP_ACHIEVED"]);
      assert.equal(run.report.steps[0].actuationStatus, "executed");

      const [item] = run.report.items;
      assert.equal(item.itemKey, article);
      assert.equal(item.evidenceStatus, "observed");
      assert.deepEqual(JSON.parse(item.fieldsJson), {key: article, label: "Story 1"});

      assert.deepEqual(run.extractedItems, [{item_key: article, fields_json: JSON.stringify({key: article, label: "Story 1"})}]);
      assert.deepEqual(run.goalLedger, [{cond_id: "articles", status: "satisfied", current_count: 1}]);
      assert.deepEqual(run.episode, {status: "Achieved", stop_reason: "GOAL_ACHIEVED"});
      assert.deepEqual(run.failures, []);
      assert.ok(run.elements.every(row => row.surface_kind === "item" && row.item_key === article));
    });
  }

  await t.test("extraction response uses fresh labels, not the initial observation", () => {
    const run = listingRun("fresh-response", {
      goal: listingGoal(TECHCRUNCH),
      frame: observationFrame(TECHCRUNCH, [{href: TREND, label: "Before extraction"}]),
      env: {NN_LISTING_ACT_FRAME: JSON.stringify(
        observationFrame(TECHCRUNCH, [{href: TREND, label: "Fresh response"}], {frameRev: 2}))},
    });
    assert.equal(run.exit, 0, run.stderr);
    assert.deepEqual(run.report.steps.map(step => step.op), ["EXTRACT_VIEWPORT_BATCH", "STOP_ACHIEVED"]);
    assert.deepEqual(JSON.parse(run.report.items[0].fieldsJson), {key: TREND, label: "Fresh response"});
    assert.deepEqual(JSON.parse(run.extractedItems[0].fields_json), {key: TREND, label: "Fresh response"});
    assert.deepEqual(run.goalLedger, [{cond_id: "articles", status: "satisfied", current_count: 1}]);
  });

  await t.test("duplicate canonical links collapse to a single canonical witness", () => {
    const run = listingRun("duplicate", {
      goal: listingGoal(TECHCRUNCH, 2),
      frame: observationFrame(TECHCRUNCH, [
        {href: TREND, label: "Alpha"},
        {href: TREND, label: "Beta"},
      ]),
    });
    assert.equal(run.exit, 3, `${run.stderr}\n${run.report.status}`);
    assert.equal(run.report.extractedItemsCount, 1, "two anchors must not double-count one article");
    assert.deepEqual(run.report.items.map(item => item.itemKey), [TREND]);
    assert.equal(run.report.stopReason, "no_sound_action_remaining", "targetCount 2 is unreachable from one canonical URL");
    assert.deepEqual(run.extractedItems.map(row => row.item_key), [TREND]);
    assert.deepEqual(run.goalLedger, [{cond_id: "articles", status: "pending", current_count: 1}]);
    assert.equal(run.episode.status, "Unachievable");
  });

  await t.test("two distinct canonical links both persist", () => {
    const second = `${TECHCRUNCH}2027/01/02/beta-gamma/`;
    const run = listingRun("two-links", {
      goal: listingGoal(TECHCRUNCH, 2),
      frame: observationFrame(TECHCRUNCH, [
        {href: TREND, label: "Alpha"},
        {href: second, label: "Beta"},
      ]),
    });
    assert.equal(run.exit, 0, run.stderr);
    assert.deepEqual(run.report.items.map(item => item.itemKey), [TREND, second]);
    assert.deepEqual(run.extractedItems.map(row => row.item_key), [TREND, second]);
    assert.equal(run.goalLedger[0].status, "satisfied");
  });
});

test("Contract A publisher listing: non-canonical links never receive listing identity", async t => {
  for (const [label, href, why] of [
    ["query", `${TREND}?utm_source=test`, "query strings are excluded, not stripped"],
    ["fragment", `${TREND}#top`, "fragments are excluded, not stripped"],
    ["off-origin", "https://example.org/2027/01/01/alpha-beta/", "another origin cannot borrow the grammar"],
    ["off-grammar", `${TECHCRUNCH}category/alpha/`, "section pages are not articles"],
  ]) {
    await t.test(`${label}: ${why}`, () => {
      const run = listingRun(`reject-${label}`, {
        goal: listingGoal(TECHCRUNCH),
        frame: observationFrame(TECHCRUNCH, [{href, label: "Story 1"}]),
      });
      assert.equal(run.exit, 3, `${run.stderr}\n${run.report.status}`);
      assert.equal(run.report.status, "Unachievable");
      assert.equal(run.report.stopReason, "no_sound_action_remaining");
      assert.equal(run.report.extractedItemsCount, 0);
      assert.deepEqual(run.report.steps.map(step => step.op), ["STOP_UNACHIEVABLE"]);
      assertNothingPersisted(run);
      assert.deepEqual(run.goalLedger, [{cond_id: "articles", status: "pending", current_count: 0}]);
    });
  }

  await t.test("listing page must equal the goal home URL", () => {
    const run = listingRun("reject-page-mismatch", {
      goal: listingGoal(TECHCRUNCH),
      frame: observationFrame(TECHCRUNCH, [{href: TREND, label: "Story 1"}], {listingPage: `${TECHCRUNCH}?q=x`}),
    });
    assert.equal(run.report.extractedItemsCount, 0);
    assertNothingPersisted(run);
  });

  await t.test("non-listing home gets no listing policy at all", () => {
    const home = "https://example.org/";
    const run = listingRun("non-route-home", {
      goal: listingGoal(home),
      frame: observationFrame(home, [{href: `${home}2027/01/01/alpha-beta/`, label: "Story 1"}]),
    });
    assert.equal(run.requests[0]?.listing, null, "OPEN must not carry a listing contract for unlisted homes");
    assert.equal(run.report.extractedItemsCount, 0);
    assertNothingPersisted(run);
  });

  await t.test("an unexposed or non-control surface is not a listing link", async sub => {
    for (const [label, patch] of [
      ["covered", {exposureState: "covered"}],
      ["unknown-exposure", {exposureState: "unknown"}],
      ["content-surface", {surfaceKind: "content"}],
      ["pre-tagged-item", {surfaceKind: "item"}],
    ]) {
      await sub.test(label, () => {
        const run = listingRun(`surface-${label}`, {
          goal: listingGoal(TECHCRUNCH),
          frame: observationFrame(TECHCRUNCH, [{href: TREND, label: "Story 1", element: patch}]),
        });
        assert.equal(run.report.extractedItemsCount, 0, label);
        assertNothingPersisted(run);
      });
    }
  });
});

test("Contract A publisher listing: blockers and missing blocker facts stop identity assignment", async t => {
  for (const [label, expected] of [
    ["captcha", {status: "PausedHuman", stopReason: "RISK_CONTROL_DETECTED", op: "PAUSE_NEEDS_HUMAN"}],
    ["auth", {status: "PausedHuman", stopReason: "HUMAN_HANDOFF_REQUIRED", op: "PAUSE_NEEDS_HUMAN"}],
    ["payment", {status: "PausedHuman", stopReason: "HUMAN_HANDOFF_REQUIRED", op: "PAUSE_NEEDS_HUMAN"}],
    ["unassessed-gap", {status: "Unachievable", stopReason: "no_sound_action_remaining", op: "STOP_UNACHIEVABLE"}],
    ["modal", {status: "Unachievable", stopReason: "no_sound_action_remaining", op: "STOP_UNACHIEVABLE"}],
  ]) {
    await t.test(`${label} blocks listing extraction`, () => {
      const blocker = {hasCaptchaBarrier: false, hasAuthBarrier: false, hasPaymentBarrier: false,
        unassessedBlockingGap: false, hasBlockingModal: false};
      const key = {
        captcha: "hasCaptchaBarrier",
        auth: "hasAuthBarrier",
        payment: "hasPaymentBarrier",
        "unassessed-gap": "unassessedBlockingGap",
        modal: "hasBlockingModal",
      }[label];
      const run = listingRun(`blocked-${label}`, {
        goal: listingGoal(TECHCRUNCH),
        frame: observationFrame(TECHCRUNCH, [{href: TREND, label: "Story 1"}], {...blocker, [key]: true}),
      });
      assert.equal(run.exit, 3, `${run.stderr}\n${run.report.status}`);
      assert.equal(run.report.status, expected.status);
      assert.equal(run.report.stopReason, expected.stopReason);
      assert.equal(run.report.steps.at(-1).op, expected.op);
      assert.ok(
        run.report.steps.every(step => step.op !== "EXTRACT_VIEWPORT_BATCH"),
        `${label}: extraction must not run while the publisher page is blocked`,
      );
      assert.equal(run.report.extractedItemsCount, 0);
      assertNothingPersisted(run);
    });
  }

  await t.test("missing blocker facts fail closed instead of assuming a clear page", () => {
    const overrides = Object.fromEntries(LISTING_BLOCKER_KEYS.map(key => [key, undefined]));
    const run = listingRun("blocked-missing-facts", {
      goal: listingGoal(TECHCRUNCH),
      frame: observationFrame(TECHCRUNCH, [{href: TREND, label: "Story 1"}], overrides),
    });
    assert.equal(run.report.extractedItemsCount, 0);
    assertNothingPersisted(run);
  });

  await t.test("a driver refusal cannot persist extracted items", () => {
    const run = listingRun("blocked-refused-risk", {
      goal: listingGoal(TECHCRUNCH),
      frame: observationFrame(TECHCRUNCH, [{href: TREND, label: "Story 1"}]),
      env: {NN_LISTING_REFUSE_RISK: "1"},
    });
    assert.equal(run.exit, 3);
    assert.equal(run.report.extractedItemsCount, 0);
    assert.ok(run.report.steps.some(step => step.actuationStatus === "refused_risk"));
    assert.deepEqual(run.extractedItems, [], "refused_risk must never persist an item");
    assert.ok(run.goalLedger.every(row => row.status !== "satisfied"));
  });

  await t.test("the projection overwrites driver-supplied items", () => {
    const run = listingRun("blocked-forged-items", {
      goal: listingGoal(TECHCRUNCH),
      frame: observationFrame(TECHCRUNCH, [{href: `${TECHCRUNCH}category/alpha/`, label: "Section"}], {}),
      env: {NN_LISTING_FORGED_ITEMS: "1"},
    });
    assert.equal(run.report.extractedItemsCount, 0, "a forged item with no observed canonical link cannot land");
    assert.deepEqual(run.extractedItems, []);
    assertNothingPersisted(run);

    const overwritten = listingRun("overwritten-items", {
      goal: listingGoal(TECHCRUNCH),
      frame: observationFrame(TECHCRUNCH, [{href: TREND, label: "Story 1"}]),
      env: {NN_LISTING_FORGED_ITEMS: "1"},
    });
    assert.equal(overwritten.report.extractedItemsCount, 1);
    assert.deepEqual(overwritten.extractedItems.map(row => row.item_key), [TREND],
      "only the projected canonical link is persisted, never the forged key");
  });

  await t.test("a stale post-actuation frame yields no identity", async sub => {
    const staleDriver = writeObservationDriver(WORK);
    for (const [label, after] of [
      ["link-vanished", observationFrame(TECHCRUNCH, [])],
      ["query-appeared", observationFrame(TECHCRUNCH, [{href: `${TREND}?promo=1`, label: "Story 1"}])],
      ["home-changed", observationFrame(TECHCRUNCH, [{href: TREND, label: "Story 1"}], {listingPage: `${TECHCRUNCH}?q=a`})],
    ]) {
      await sub.test(label, () => {
        const run = listingRun(`stale-${label}`, {
          goal: listingGoal(TECHCRUNCH),
          frame: observationFrame(TECHCRUNCH, [{href: TREND, label: "Story 1"}]),
          driver: staleDriver,
          env: {NN_LISTING_ACT_FRAME: JSON.stringify(after)},
        });
        assert.equal(run.report.extractedItemsCount, 0);
        assert.deepEqual(run.extractedItems, []);
      });
    }
  });
});

test("Contract A publisher listing: the shipped driver denies non-listing operations", async t => {
  const goal = listingGoal(TECHCRUNCH);
  const frame = observationFrame(TECHCRUNCH, [{href: TREND, label: "Story 1"}]);

  const session = async () => {
    const child = spawn(process.execPath, [PAGE_BRIDGE_DRIVER], {
      encoding: "utf8",
      env: {...process.env, NN_BROWSER_BACKEND: "http-viewport",
        ...bridgeEnv(null, frame, TECHCRUNCH)},
      stdio: ["pipe", "pipe", "pipe"],
    });
    const lines = createInterface({input: child.stdout})[Symbol.asyncIterator]();
    let stderr = "";
    child.stderr.on("data", chunk => (stderr += chunk));
    let stdinError;
    child.stdin.on("error", error => { stdinError = error; });
    const exited = new Promise(done => child.on("close", done));
    const send = async message => {
      child.stdin.write(`${JSON.stringify(message)}\n`);
      const line = await lines.next();
      assert.equal(stdinError, undefined, `driver stdin failed: ${stdinError}`);
      assert.equal(line.done, false, `driver closed early: ${stderr}`);
      return JSON.parse(line.value);
    };
    const close = async () => {
      try {
        await send({cmd: "CLOSE"});
      } finally {
        child.stdin.end();
        child.kill();
        await exited;
      }
    };
    return {send, close};
  };

  const open = (ops, blockers) => ({
    cmd: "OPEN", runId: "r", profileId: "iso-publisher-listing", profileTier: "Tier0_Ephemeral",
    initialScrollY: 0, url: TECHCRUNCH, statusTo: null, goal,
    listing: ops === null ? null : {ops, blockers},
  });
  const actuate = op => ({
    cmd: "ACTUATE", op, docEpoch: 1, frameRev: 1, targetElemKey: "e1", hitX: 180, hitY: 60,
    expectedTag: "a", expectedRole: "link", expectedLabel: "Story 1", navKind: "next", scrollDy: 200,
  });

  await t.test("LISTING_OP_NOT_AUTHORIZED for click, navigation and typing", async () => {
    const page = await session();
    try {
      const opened = await page.send(open(LISTING_READ_OPS, LISTING_BLOCKER_KEYS));
      assert.equal(opened.ok, true, JSON.stringify(opened));
      for (const op of NON_LISTING_OPS) {
        const reply = await page.send(actuate(op));
        assert.equal(reply.ok, false, `${op} must be refused: ${JSON.stringify(reply)}`);
        assert.equal(reply.errorCode, "OBSERVATION_INCOMPLETE", op);
        assert.equal(reply.message, "LISTING_OP_NOT_AUTHORIZED", op);
      }
      for (const op of ["WAIT_VISUAL_SETTLE", "EXTRACT_VIEWPORT_BATCH"]) {
        const reply = await page.send(actuate(op));
        assert.equal(reply.ok, true, `${op} is an authorized read op: ${JSON.stringify(reply)}`);
        assert.equal(reply.message, undefined, op);
      }
    } finally {
      await page.close();
    }
  });

  await t.test("the same operations are not refused when no listing contract was opened", async () => {
    const page = await session();
    try {
      assert.equal((await page.send(open(null, null))).ok, true);
      const click = await page.send(actuate("KEY_TYPE_TEXT"));
      assert.equal(click.ok, true, JSON.stringify(click));
      assert.notEqual(click.message, "LISTING_OP_NOT_AUTHORIZED",
        "the denial must come from the listing authorization, not a generic driver rule");
    } finally {
      await page.close();
    }
  });

});

test("Contract A publisher listing: contracts that are not plain homepage extraction are not redirected", async t => {
  for (const [label, goal, frameFactory] of [
    ["page_read", {...listingGoal(TECHCRUNCH), goalKind: "page_read"},
      () => observationFrame(TECHCRUNCH, [{href: TREND, label: "Story 1"}], {visibleTexts: []})],
    ["stopBeforePay-false", {...listingGoal(TECHCRUNCH), stopBeforePay: false},
      () => observationFrame(TECHCRUNCH, [{href: TREND, label: "Story 1"}])],
    ["non-required-condition", {...listingGoal(TECHCRUNCH),
      conditions: [{id: "articles", kind: "extract_items", targetCount: 1, required: false}]},
      () => observationFrame(TECHCRUNCH, [{href: TREND, label: "Story 1"}])],
  ]) {
    await t.test(label, () => {
      const run = listingRun(`no-listing-${label}`, {
        goal,
        frame: frameFactory(),
        driver: PAGE_BRIDGE_DRIVER,
      });
      assert.equal(run.requests.length, 0);
      assert.equal(run.report.extractedItemsCount, 0);
      assert.deepEqual(run.extractedItems, []);
    });
  }

  await t.test("three sites keep their own grammars under one shared table", () => {
    const run = listingRun("cross-site-grammar", {
      goal: listingGoal(ITHOME),
      frame: observationFrame(ITHOME, [
        {href: TREND, label: "TechCrunch article"},
        {href: ITHOME_ARTICLE, label: "ITHome article"},
      ]),
    });
    assert.deepEqual(run.report.items.map(item => item.itemKey), [ITHOME_ARTICLE],
      "a techcrunch path on the ithome home must be rejected");
    assert.equal(run.exit, 0);
  });
});

test("retained signed binary is not modified by the behavioral suite", () => {
  const after = createHash("sha256").update(readFileSync(BROWSER_BIN)).digest("hex");
  assert.equal(after, ROOT_SHA256, "the retained signed dist binary must stay byte-identical");
  const version = spawnSync(BROWSER_BIN, ["--version"], {encoding: "utf8"});
  assert.equal(version.status, 0);
  const identity = parseJson(version.stdout, "--version");
  assert.match(identity.binaryVersion, /^0\.1\.0\+[a-f0-9]{40}$/);
});
