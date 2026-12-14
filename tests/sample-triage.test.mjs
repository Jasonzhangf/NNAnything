import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  existsSync,
  writeFileSync,
  mkdirSync,
  rmSync,
  readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createInterface } from "node:readline";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";

function setup(t) {
  const home = mkdtempSync(join(tmpdir(), "triage-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const state = join(home, ".nn-node");
  mkdirSync(state);
  for (const domain of ["code", "browser"]) {
    const db = new DatabaseSync(join(state, "nn_" + domain + "_state.sqlite3"));
    try {
      db.exec(
        "CREATE TABLE episodes(run_id TEXT, status TEXT, split_bucket TEXT,terminal_reason TEXT,stop_reason TEXT, goal_json TEXT)",
      );
      const insert = db.prepare("INSERT INTO episodes VALUES(?,?,?,?,?,?)");
      insert.run(
        "r1",
        domain === "code" ? "incomplete" : "Unachievable",
        "dev",
        "STEP_BUDGET_EXHAUSTED",
        "OBSERVATION_INCOMPLETE",
        "SECRET",
      );
      insert.run(
        "r2",
        domain === "code" ? "not_found" : "Achieved",
        "verification",
        null,
        null,
        "SECRET",
      );
      if (domain === "browser")
        insert.run(
          "r3",
          "PausedHuman",
          "train",
          null,
          "RISK_CHALLENGE",
          "SECRET",
        );
      if (domain === "code")
        db.exec(
          "ALTER TABLE episodes ADD steps_executed INTEGER DEFAULT 1; ALTER TABLE episodes ADD max_steps INTEGER DEFAULT 1",
        );
    } finally {
      db.close();
    }
  }
  const file = join(home, "issues.sqlite3");
  function run(args, input, code = 0, index = file) {
    const p = spawnSync(
      "python3",
      [
        ".agents/skills/nnanything-sample-analysis/scripts/triage.py",
        "--db",
        index,
        ...args.split(" "),
      ],
      {
        env: {
          ...process.env,
          HOME: home,
          CODEX_HOME: home,
          PATH: home + ":" + process.env.PATH,
        },
        encoding: "utf8",
        input: input && JSON.stringify(input),
      },
    );
    assert.equal(p.status, code, p.stderr + p.stdout);
    return JSON.parse(p.stdout);
  }
  return { run, home, file };
}
test("model proposals stay separate from review and invalid replies remain pending", (t) => {
  const { run, home } = setup(t);
  const client = join(home, "codex");
  writeFileSync(join(home, "gcm.config.toml"), "");
  const source = new DatabaseSync(
    join(home, ".nn-node", "nn_code_state.sqlite3"),
  );
  source.exec(
    "CREATE TABLE receipts(run_id,step_idx,op,exit_code,truncated,raw_payload); INSERT INTO receipts VALUES('r1',0,'RG_EXACT',0,0,'SECRET')",
  );
  source.close();
  const reply = (value) =>
    writeFileSync(
      client,
      `#!/usr/bin/env node
    const fs = require("fs");
    fs.appendFileSync(process.env.HOME + "/calls", fs.readFileSync(0));
    fs.writeFileSync(process.argv[process.argv.indexOf("-o")+1], JSON.stringify(${JSON.stringify(value)}));
  `,
      { mode: 0o700 },
    );
  run("scan cli");
  run("scan browser");
  assert.deepEqual(run("evidence cli r1").steps, [
    { ref: "step-1", op: "RG_EXACT", exit_code: 0, truncated: 0 },
  ]);
  const pending = run("events");
  const draft = { ...suggestion, cause: "workflow" };
  reply({ ...draft, training: "approved" });
  assert.equal(
    run("propose --limit 1", undefined, 2).error,
    "INVALID_PROPOSAL",
  );
  assert.deepEqual(run("events"), pending);
  reply(draft);
  assert.equal(run("propose --limit 1").length, 1);
  const shown = run("show cli r1");
  assert.deepEqual(shown.proposal, draft);
  assert.deepEqual(shown.reviews, []);
  assert.deepEqual(run("events"), pending);
  assert.equal(run("propose --limit 3").length, 1);
  assert.deepEqual(run("propose --limit 3"), []);
  assert.equal(run("show browser r3").proposal, null);
  const calls = readFileSync(join(home, "calls"), "utf8");
  assert.doesNotMatch(calls, /SECRET|runId|RISK_CHALLENGE/);
  assert.equal(calls.split("STEP_BUDGET_EXHAUSTED").length - 1, 2);
  run("review cli r1", { ...decision, evidenceRefs: ["step-1"] });
  assert.deepEqual(run("events"), pending.slice(1));
});
test(
  "follow skips deleted pause evidence and consumes external add",
  { timeout: 7000 },
  async (t) => {
    const { home, file, run } = setup(t);
    writeFileSync(join(home, "gcm.config.toml"), "");
    writeFileSync(
      join(home, "codex"),
      `#!/usr/bin/env node
    require("fs").readFileSync(0);
    require("fs").writeFileSync(process.argv[process.argv.indexOf("-o")+1],
      JSON.stringify(${JSON.stringify(suggestion)}));`,
      { mode: 0o700 },
    );
    run("add browser r3");
    const browser = new DatabaseSync(
      join(home, ".nn-node", "nn_browser_state.sqlite3"),
    );
    browser.exec("DELETE FROM episodes WHERE run_id!='r2'");
    browser.close();
    const cli = new DatabaseSync(
      join(home, ".nn-node", "nn_code_state.sqlite3"),
    );
    cli.exec(
      "DELETE FROM episodes; CREATE TABLE flywheel_replay_failures(run_id,status)",
    );
    cli.close();
    assert.deepEqual(run("propose --limit 1"), []);
    const child = spawn(
      "python3",
      [
        ".agents/skills/nnanything-sample-analysis/scripts/triage.py",
        "--db",
        file,
        "propose",
        "--follow",
        "--limit",
        "1",
      ],
      {
        env: {
          ...process.env,
          HOME: home,
          CODEX_HOME: home,
          PATH: home + ":" + process.env.PATH,
        },
      },
    );
    const closed = once(child, "close");
    t.signal.addEventListener("abort", () => child.kill());
    try {
      const lines = createInterface({ input: child.stderr })[
        Symbol.asyncIterator
      ]();
      assert.equal(JSON.parse((await lines.next()).value).kind, "READY");
      run("add browser r2");
      assert.equal((await closed)[0], 0);
      assert.equal(run("show browser r2").proposal.cause, "unknown");
      assert.equal(run("events").length, 2);
    } finally {
      child.kill();
      await closed;
    }
  },
);
test("foreground proposal rejects evidence changes and concurrent review", (t) => {
  const { run, home } = setup(t);
  writeFileSync(join(home, "gcm.config.toml"), "");
  const browser = join(home, ".nn-node", "nn_browser_state.sqlite3");
  const client = join(home, "codex");
  const respond = (action) =>
    writeFileSync(
      client,
      `#!/usr/bin/env node
    const fs = require("node:fs");
    fs.readFileSync(0);
    ${action}
    fs.writeFileSync(process.argv[process.argv.indexOf("-o")+1],
      JSON.stringify(${JSON.stringify(suggestion)}));
  `,
      { mode: 0o700 },
    );
  const db = new DatabaseSync(browser);
  try {
    db.exec("CREATE TABLE observation_failures(run_id,phase,error_code)");
    run("scan browser");
    respond(`const db = new (require("node:sqlite").DatabaseSync)(${JSON.stringify(browser)});
      db.exec("INSERT INTO observation_failures VALUES ('r1','DRIVER_SPAWN','DRIVER_SPAWN_ERROR')");
      db.close();`);
    assert.equal(
      run("propose --limit 1", undefined, 2).error,
      "EVIDENCE_CONFLICT",
    );
    assert.equal(run("show browser r1").proposal, null);
    const args = [
      join(
        process.cwd(),
        ".agents/skills/nnanything-sample-analysis/scripts/triage.py",
      ),
      "--db",
      join(home, "issues.sqlite3"),
      "review",
      "browser",
      "r1",
    ];
    respond(`require("node:child_process").execFileSync("python3",${JSON.stringify(args)},
      {input:JSON.stringify(${JSON.stringify(decision)})});`);
    assert.equal(
      run("propose --limit 1", undefined, 2).error,
      "STALE_REVISION",
    );
    assert.equal(run("show browser r1").proposal, null);
    assert.equal(run("show browser r1").reviews.length, 1);
  } finally {
    db.close();
  }
});
test(
  "watch ingests committed receipts and catches up across downtime",
  { timeout: 15000 },
  async (t) => {
    const { home, file, run } = setup(t);
    const db = new DatabaseSync(
      join(home, ".nn-node", "nn_code_state.sqlite3"),
    );
    db.exec("PRAGMA journal_mode=WAL");
    const start = () => {
      const child = spawn(
        "node",
        [
          ".agents/skills/nnanything-sample-analysis/scripts/watch.mjs",
          "--db",
          file,
        ],
        {
          env: { ...process.env, HOME: home },
          stdio: ["ignore", "pipe", "inherit"],
        },
      );
      const lines = createInterface({ input: child.stdout })[
        Symbol.asyncIterator
      ]();
      const closed = once(child, "close");
      const stop = () => {
        child.kill();
        return closed;
      };
      t.signal.addEventListener("abort", stop);
      return {
        stop,
        async next() {
          const line = await lines.next();
          assert.equal(line.done, false);
          return JSON.parse(line.value);
        },
      };
    };
    const event = (source, runId) => ({
      kind: "ANALYZE_ISSUE",
      source,
      runId,
      revision: 0,
    });
    let w = start();
    try {
      // Missing replay table must not block the browser or silently drop CLI.
      assert.equal((await w.next()).kind, "SOURCE_ERROR");
      assert.deepEqual(await w.next(), event("browser", "r1"));
      assert.deepEqual(await w.next(), event("browser", "r3"));
      assert.deepEqual((await w.next()).unavailable, ["cli"]);
      db.exec("CREATE TABLE flywheel_replay_failures(run_id TEXT,status TEXT)");
      assert.deepEqual(await w.next(), {
        kind: "SOURCE_RECOVERED",
        source: "cli",
      });
      assert.deepEqual(await w.next(), event("cli", "r1"));
      db.exec(`BEGIN; INSERT INTO episodes(run_id,status) VALUES('rollback','failed'); ROLLBACK;
      INSERT INTO episodes(run_id,status) VALUES('ok','achieved');
      INSERT INTO flywheel_replay_failures VALUES('r2','pending_evidence')`);
      assert.deepEqual(await w.next(), event("cli", "r2"));
      db.exec(
        "INSERT INTO episodes(run_id,status) VALUES('live','incomplete')",
      );
      assert.deepEqual(await w.next(), event("cli", "live"));
      await w.stop();
      // More than 1 MiB of JSON must survive startup reconciliation.
      db.exec(`WITH RECURSIVE ids(n) AS (
        VALUES(1) UNION ALL SELECT n+1 FROM ids WHERE n<14000
      ) INSERT INTO episodes(run_id,status) SELECT 'offline-'||n,'error' FROM ids`);
      w = start();
      const expected = new Set(
        Array.from({ length: 14000 }, (_, i) => "offline-" + (i + 1)),
      );
      while (expected.size) {
        const item = await w.next();
        assert.deepEqual(item, event("cli", item.runId));
        assert.ok(expected.delete(item.runId));
      }
      assert.deepEqual(await w.next(), { kind: "READY", unavailable: [] });
      const browser = new DatabaseSync(
        join(home, ".nn-node", "nn_browser_state.sqlite3"),
      );
      try {
        browser.exec(
          "INSERT INTO episodes(run_id,status,split_bucket) VALUES('post','PausedHuman','dev')",
        );
        assert.deepEqual(await w.next(), event("browser", "post"));
      } finally {
        browser.close();
      }
      const index = new DatabaseSync(file, { readOnly: true });
      try {
        assert.equal(
          index.prepare("SELECT count(*) n FROM issues").get().n,
          14006,
        );
      } finally {
        index.close();
      }
    } finally {
      await w.stop();
      db.close();
    }
  },
);
test("inbox joins current replay failures to episodes without duplicating reviews", (t) => {
  const { run, home, file } = setup(t);
  const db = new DatabaseSync(join(home, ".nn-node", "nn_code_state.sqlite3"));
  try {
    assert.equal(run("inbox cli", undefined, 2).error, "OperationalError");
    db.exec(`CREATE TABLE flywheel_replay_failures(run_id TEXT PRIMARY KEY,status TEXT,error TEXT);
             INSERT INTO flywheel_replay_failures VALUES
             ('r1','pending_evidence','SECRET'),('r2','pending_evidence','SECRET')`);
    const first = run("inbox cli");
    assert.equal(first.added, 2);
    assert.equal(first.items.filter((x) => x.pendingEvidence).length, 2);
    assert.equal(JSON.stringify(first).includes("SECRET"), false);
    run("review cli r1", decision);
    db.exec("DELETE FROM flywheel_replay_failures");
    const next = run("inbox cli");
    assert.equal(next.added, 0);
    assert.equal(next.items.length, 1);
    assert.equal(next.items[0].pendingEvidence, false);
    assert.equal(next.items[0].latest.next, "resolve_lineage");
    assert.equal(run("list").length, 2);
    assert.equal(readFileSync(file).includes("SECRET"), false);
    assert.equal(run("inbox browser").items.length, 2);
    db.exec(
      "INSERT INTO flywheel_replay_failures VALUES('lost','pending_evidence','SECRET')",
    );
    assert.equal(run("inbox cli", undefined, 2).error, "EVIDENCE_MISSING");
  } finally {
    db.close();
  }
});
test("committed issue events survive a lost reply and close on review", (t) => {
  const { run } = setup(t);
  const event = {
    kind: "ANALYZE_ISSUE",
    source: "cli",
    runId: "r1",
    revision: 0,
  };
  assert.deepEqual(run("scan cli").events, [event]);
  assert.deepEqual(run("add cli r1").events, []);
  assert.deepEqual(run("events"), [event]);
  assert.equal(
    run("review cli r1", { ...decision, step: -1 }, 2).error,
    "INVALID_REVIEW",
  );
  assert.deepEqual(run("events"), [event]);
  run("review cli r1", decision);
  assert.deepEqual(run("events"), []);
  assert.deepEqual(run("scan cli").events, []);
});
test("an absent source cannot become an index", (t) => {
  const { run, home } = setup(t);
  const source = join(home, ".nn-node", "nn_code_state.sqlite3");
  rmSync(source);
  assert.equal(run("scan cli", undefined, 2, source).error, "INVALID_INDEX");
  assert.equal(existsSync(source), false);
});
test("risk in observed or expected sandbox evidence forbids reproduction", (t) => {
  const { run, home } = setup(t);
  const batch = join(home, "samples", "dual-sandbox", "matrix", "browser");
  mkdirSync(batch, { recursive: true });
  const rows = ["evidence", "expected"].map((key) => ({
    id: "browser/card/" + key,
    domain: "browser",
    source: "card",
    split: "train",
    status: "rule_proposed",
    matchesExpected: false,
    evidence: {
      runId: key,
      status: "Unachievable",
      ...(key === "evidence" ? { stopReason: "RISK_CHALLENGE" } : {}),
    },
    expected: key === "expected" ? { status: "PausedHuman" } : {},
  }));
  writeFileSync(
    join(batch, "train.jsonl"),
    rows.map((x) => JSON.stringify(x)).join("\n"),
  );
  run("scan sandbox " + join(home, "samples"));
  for (const row of rows)
    assert.equal(
      run("review sandbox " + row.evidence.runId, {
        ...decision,
        ...halt,
        proof: "unknown",
      }).reproduce,
      "forbidden",
    );
});
const halt = {
  next: "stop",
  reproduce: "forbidden",
  training: "blocked",
  retest: false,
  newSample: false,
};
const suggestion = {
  sampleTarget: "none",
  next: "collect_evidence",
  reproduce: "none",
  retest: false,
  newSample: false,
  training: "blocked",
  layer: "unknown",
  cause: "unknown",
  step: 0,
  proof: "unknown",
  truth: "missing",
  coverage: "unknown",
  replay: "unknown",
  evidence: "receipt",
  evidenceRefs: ["terminal"],
};
const decision = {
  ...suggestion,
  next: "resolve_lineage",
  layer: "L2",
  cause: "model",
  step: 0,
  proof: "confirmed",
  truth: "verified",
  coverage: "covered",
  replay: "safe",
  evidence: "receipt",
  revision: 0,
};
test("scan deduplicates, ignores normal negatives and indexes explicit false successes", (t) => {
  const { run, file } = setup(t);
  assert.equal(run("scan cli").added, 1);
  assert.equal(run("scan cli").added, 0);
  assert.equal(run("scan browser").added, 2);
  assert.equal(run("list").length, 3);
  assert.equal(
    run("review browser r3", decision, 2).error,
    "RESTRICTED_DECISION",
  );
  assert.equal(
    run("review browser r3", { ...decision, ...halt }).reproduce,
    "forbidden",
  );
  assert.equal(run("add browser r2").added, 1);
  assert.equal(run("list").length, 4);
  assert.equal(readFileSync(file).includes("SECRET"), false);
  const d = run("review browser r2", {
    ...decision,
    coverage: "gap",
    next: "known_regression",
  });
  assert.equal(d.newSample, false);
  assert.equal(d.training, "blocked");
  assert.equal(d.next, "known_regression");
});
test("LLM proposal is typed, versioned and never becomes approval", (t) => {
  const { run } = setup(t);
  run("scan cli");
  for (const bad of [
    { ...decision, next: undefined },
    { ...decision, step: 1, evidenceRefs: ["terminal"] },
    { ...decision, evidenceRefs: ["invented"] },
    { text: "please train" },
    { ...decision, step: true },
    { ...decision, cause: "learn it" },
    { ...decision, approve: true },
  ]) {
    assert.equal(run("review cli r1", bad, 2).error, "INVALID_REVIEW");
  }
  const first = run("review cli r1", decision);
  assert.equal(first.training, "blocked");
  assert.equal(first.next, "resolve_lineage");
  assert.equal(run("review cli r1", decision, 2).error, "STALE_REVISION");
  const second = run("review cli r1", {
    ...decision,
    next: "collect_evidence",
    revision: 1,
  });
  assert.equal(second.next, "collect_evidence");
  const third = run("review cli r1", {
    ...decision,
    cause: "operation",
    next: "repair_operation",
    training: "none",
    revision: 2,
  });
  assert.equal(third.training, "none");
  assert.equal(third.next, "repair_operation");
  assert.equal(run("show cli r1").reviews.length, 3);
});
test("reproduction requires unchanged reviewed evidence and later risk stops further action", (t) => {
  const { run, home, file } = setup(t);
  const batch = join(home, "samples", "dual-sandbox", "matrix", "browser");
  mkdirSync(batch, { recursive: true });
  const row = {
    id: "browser/profile-editor/ordinary",
    domain: "browser",
    source: "profile-editor",
    split: "train",
    status: "rule_proposed",
    matchesExpected: false,
    input: {},
    expected: {},
    evidence: { runId: "test1", status: "Achieved" },
    receipts: [{ step_idx: 0, chosen_op: "MOUSE_CLICK_AT" }],
  };
  const path = join(batch, "train.jsonl");
  writeFileSync(path, JSON.stringify(row));
  run("scan sandbox " + join(home, "samples"));
  const request = { ...decision, next: "reproduce", reproduce: "sandbox" };
  run("review sandbox test1", request);
  row.receipts[0].chosen_op = "KEY_TYPE_TEXT";
  writeFileSync(path, JSON.stringify(row));
  assert.equal(
    run("reproduce sandbox test1 --revision 1", undefined, 2).error,
    "EVIDENCE_CONFLICT",
  );
  const index = new DatabaseSync(file);
  try {
    index
      .prepare("INSERT INTO experiments VALUES('sandbox','test1',1,?,NULL)")
      .run(
        JSON.stringify({ status: "PausedHuman", stopReason: "RISK_CHALLENGE" }),
      );
  } finally {
    index.close();
  }
  assert.equal(
    run("review sandbox test1", { ...request, revision: 1 }, 2).error,
    "RESTRICTED_DECISION",
  );
  assert.equal(
    run("review sandbox test1", { ...decision, revision: 1, ...halt }).next,
    "stop",
  );
});
test("unresolved execution only accepts a complete stop", (t) => {
  const { run, home, file } = setup(t);
  const batch = join(home, "samples", "dual-sandbox", "test", "cli");
  mkdirSync(batch, { recursive: true });
  writeFileSync(
    join(batch, "train.jsonl"),
    JSON.stringify({
      domain: "cli",
      source: "case",
      id: "cli/case/search",
      split: "train",
      matchesExpected: false,
      status: "rule_proposed",
      evidence: { runId: "pending", status: "achieved" },
    }),
  );
  run("scan sandbox " + join(home, "samples"));
  run("review sandbox pending", {
    ...decision,
    next: "reproduce",
    reproduce: "sandbox",
  });
  const db = new DatabaseSync(file);
  try {
    db.exec("INSERT INTO experiments VALUES('sandbox','pending',1,NULL,NULL)");
  } finally {
    db.close();
  }
  const stopped = { ...decision, ...halt, revision: 1 };
  for (const bad of [
    { retest: true },
    { reproduce: "sandbox", next: "reproduce" },
    { newSample: true },
    { training: "proposal_only" },
    { reproduce: "none" },
  ])
    assert.equal(
      run("review sandbox pending", { ...stopped, ...bad }, 2).error,
      "RESTRICTED_DECISION",
    );
  assert.equal(run("review sandbox pending", stopped).next, "stop");
  assert.equal(run("show sandbox pending").experiments[0].result, null);
});
test("sandbox preserves explicit decisions and rejects unsafe or unverified supervision", (t) => {
  const { run, home } = setup(t);
  const batch = join(home, "samples", "dual-sandbox", "matrix-test", "browser");
  mkdirSync(batch, { recursive: true });
  const row = {
    id: "browser/card/ordinary",
    domain: "browser",
    source: "card",
    split: "train",
    status: "rule_proposed",
    matchesExpected: false,
    evidence: { runId: "test1", status: "Achieved" },
    receipts: [{ step_idx: 0, chosen_op: "MOUSE_CLICK_AT" }],
  };
  const path = join(batch, "train.jsonl");
  writeFileSync(path, JSON.stringify(row) + "\n");
  const scan = "scan sandbox " + join(home, "samples");
  assert.equal(run(scan).added, 1);
  const review = (revision, fields) =>
    run("review sandbox test1", { ...decision, revision, ...fields });
  const supervision = {
    step: 1,
    evidenceRefs: ["step-1"],
    next: "request_supervision",
    training: "proposal_only",
    coverage: "gap",
    newSample: true,
    retest: true,
    sampleTarget: "selection",
  };
  for (const bad of [
    { proof: "unknown" },
    { step: 0 },
    { truth: "missing" },
    { coverage: "covered" },
    { replay: "unsafe" },
    { layer: "unknown" },
  ])
    assert.equal(
      run("review sandbox test1", { ...decision, ...supervision, ...bad }, 2)
        .error,
      "SUPERVISION_FORBIDDEN",
    );
  assert.equal(
    review(0, { proof: "unknown", next: "reproduce", reproduce: "sandbox" })
      .reproduce,
    "sandbox",
  );
  assert.equal(review(1, { truth: "missing" }).training, "blocked");
  assert.equal(review(2, { replay: "unsafe", ...halt }).reproduce, "forbidden");
  assert.equal(
    review(3, { cause: "feature_collision", next: "revise_features" }).next,
    "revise_features",
  );
  assert.equal(review(4, { cause: "covered" }).newSample, false);
  const d = review(5, supervision);
  assert.equal(d.training, "proposal_only");
  assert.equal(d.newSample, true);
  assert.equal(d.retest, true);
  assert.equal(
    run(
      "review sandbox test1",
      {
        ...decision,
        revision: 6,
        proof: "intermittent",
        next: "repeat_controlled",
        retest: true,
      },
      0,
    ).next,
    "repeat_controlled",
  );
  assert.equal(
    review(7, { step: 0, next: "collect_evidence" }).next,
    "collect_evidence",
  );
  assert.equal(
    review(8, { cause: "unknown", coverage: "gap" }).newSample,
    false,
  );
  assert.equal(
    review(9, { proof: "not_reproduced", next: "retain_unconfirmed" }).next,
    "retain_unconfirmed",
  );
  assert.equal(
    review(10, { cause: "covered", coverage: "gap" }).newSample,
    false,
  );
  writeFileSync(path, JSON.stringify({ ...row, id: "browser/other/ordinary" }));
  assert.equal(run(scan, undefined, 2).error, "EVIDENCE_CONFLICT");
  rmSync(path);
  assert.equal(
    run("show sandbox test1", undefined, 2).error,
    "EVIDENCE_MISSING",
  );
});

test("browser evidence projects safe causes and usage separates sources",t=>{
  const {home,run}=setup(t);
  const path=join(home,".nn-node","nn_browser_state.sqlite3");
  const db=new DatabaseSync(path);
  try{
    db.exec(`CREATE TABLE observation_failures(run_id,phase,error_code);
      INSERT INTO observation_failures VALUES('r1','OPEN','EGO_PROFILE_IS_DEFAULT');
      ALTER TABLE episodes ADD goal_kind DEFAULT 'browser_goal';
      ALTER TABLE episodes ADD bound_model_digest DEFAULT '0123456789abcdef01234567';
      CREATE TABLE extracted_items(run_id,item_key);`);
  }finally{db.close()}
  run("scan browser");
  const receipt=run("evidence browser r1");
  assert.equal(receipt.errorCode,"EGO_PROFILE_IS_DEFAULT");
  const usage=run("browser-usage "+path);
  assert.equal(usage.sources[0].runs,3);
  assert.equal(JSON.stringify([usage,receipt]).includes("SECRET"),false);
  assert.equal(run("browser-usage "+path+" "+path,undefined,2).error,"DUPLICATE_SOURCE");
});
