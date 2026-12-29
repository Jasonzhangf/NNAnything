import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const bin = resolve(
  process.env.NN_CODE_TEST_BIN
    ?? process.env.NN_CODE_BIN
    ?? fileURLToPath(new URL('../dist/bin/nn-code', import.meta.url)),
);
const model = process.env.NN_CODE_MODEL ?? join(homedir(), '.nn-node/models/nn-code-policy.nnbin');

function makeEnv(home) {
  return {
    HOME: home,
    PATH: process.env.PATH,
    NN_CODE_NO_AUTO_DAEMON: '1',
    NN_CODE_MODEL: model,
    NN_CALLER: 'latency-test',
  };
}

function runCli(env, cwd, expectedCode, args) {
  const res = spawnSync(bin, args, { cwd, env, encoding: 'utf8', timeout: 30000 });
  assert.ifError(res.error);
  assert.equal(res.status, expectedCode, `${res.stderr}\n${res.stdout.slice(0, 800)}`);
  return JSON.parse(res.stdout);
}

function sql(dbPath, query) {
  return execFileSync('sqlite3', [dbPath, query], { encoding: 'utf8' }).trim();
}

for (const legacy of [4, 5, 6, 7]) test(`v${legacy} upgrades once and preserves history while expanding query kinds`, (t) => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'nn-code-v4-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const repo = join(home, 'repo');
  mkdirSync(repo);
  writeFileSync(join(repo, 'seed.ts'), 'export function seedSym() {}\n');
  const db = join(home, 'state.sqlite3');
  const query = () => runCli(makeEnv(home), home, 0, [
    'symbols', '--repo', repo, '--scope', '.', '--symbol', 'seedSym', '--db-path', db,
  ]);
  assert.equal(query().status, 'achieved');
  const id = sql(db, 'SELECT quote(run_id) FROM episodes;');
  const history = () => sql(db, `SELECT * FROM episodes JOIN receipts USING(run_id) WHERE run_id=${id} ORDER BY receipt_id;`);
  const before = history();
  assert.ok(before);
  // Recreate the old CHECK without touching the receipt table or its foreign key.
  const schema = sql(db, "SELECT sql FROM sqlite_master WHERE name='episodes';");
  const priorKinds = schema.replace(",'git','diff-impact'", '');
  const old = (legacy < 6 ? priorKinds.replace(",'files','slice','struct'", '') : priorKinds)
    .replace('CREATE TABLE episodes', 'CREATE TABLE legacy_episodes');
  sql(db, `PRAGMA foreign_keys=OFF; BEGIN;
    ${old}; INSERT INTO legacy_episodes SELECT * FROM episodes;
    DROP TABLE episodes; ALTER TABLE legacy_episodes RENAME TO episodes;
    ${legacy === 4 ? 'DROP TABLE flywheel_worktrees;' : ''}
    PRAGMA user_version=${legacy}; COMMIT;`);
  assert.equal(history(), before);
  writeFileSync(join(repo, 'config.json'), '{"key":1}');
  const countsBefore = sql(db, 'SELECT (SELECT COUNT(*) FROM episodes), (SELECT COUNT(*) FROM receipts);');
  const reads = [
    ['files', 'RG_FILES', '--scope', '.'],
    ['slice', 'SLICE', '--range', 'seed.ts:1-1'],
    ['struct', 'STRUCT', '--file', 'config.json', '--path', 'key'],
  ];
  for (const kind of ['git', 'diff-impact', ...(legacy < 6 ? reads.map(([kind]) => kind) : [])]) {
    assert.throws(() => sql(db, `UPDATE episodes SET query_kind='${kind}' WHERE run_id=${id};`), /CHECK constraint failed/);
  }
  // Opening alone must preserve all rows and restore the expanded CHECK, even
  // if another feature already wrote version 7 with the older kind subset.
  const opened = runCli(makeEnv(home), home, 4, ['git', 'commit', '--repo', repo, '--db-path', db]);
  assert.equal(opened.reasonCode, 'GIT_REQUEST_INVALID');
  assert.equal(sql(db, 'PRAGMA user_version;'), '7');
  assert.equal(sql(db, 'SELECT (SELECT COUNT(*) FROM episodes), (SELECT COUNT(*) FROM receipts);'), countsBefore);
  assert.equal(history(), before);
  assert.equal(sql(db, "SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND name='idx_receipts_run';"), '1');
  for (const round of [1, 2]) {
    assert.equal(query().status, 'achieved');
    sql(db, 'SELECT git_dir, archived_at_ms FROM flywheel_worktrees;');
    for (const [kind, op, ...args] of reads) {
      const result = runCli(makeEnv(home), home, 0, [kind, '--repo', repo, '--db-path', db, ...args]);
      assert.equal(result.telemetry.status, 'persisted');
      assert.equal(sql(db, `SELECT COUNT(*) FROM episodes JOIN receipts USING(run_id)
        WHERE query_kind='${kind}' AND op='${op}';`), String(round));
    }
    assert.equal(sql(db, 'PRAGMA user_version;'), '7');
    assert.throws(() => sql(db, `UPDATE episodes SET query_kind='unknown' WHERE run_id=${id};`), /CHECK constraint failed/);
    assert.equal(history(), before);
  }
});

test('user_version=0 legacy DB upgrades cleanly to user_version=7 with zero row loss', (t) => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'nn-code-fastpath-mig-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const repo = join(home, 'repo');
  mkdirSync(repo);
  writeFileSync(join(repo, 'index.ts'), 'export function seedSym() { return 1; }\n');
  const dbPath = join(home, 'state.sqlite3');

  // Construct a pre-migration DB (user_version = 0, no declarations_only, no 'symbol_list' CHECK, no telemetry columns).
  execFileSync('sqlite3', [dbPath], {
    input: `
PRAGMA user_version = 0;
CREATE TABLE episodes (
  run_id             TEXT PRIMARY KEY,
  repo_id            TEXT NOT NULL,
  repo_root          TEXT NOT NULL,
  query_kind         TEXT NOT NULL CHECK (query_kind IN ('symbols','calls','value_flow_origin','value_flow_sink')),
  target_symbol      TEXT NOT NULL,
  language_filter    TEXT NOT NULL,
  authorized_scopes  TEXT NOT NULL,
  result_mode        TEXT NOT NULL CHECK (result_mode IN ('one','all')),
  anchor_file        TEXT,
  anchor_line        INTEGER,
  anchor_col         INTEGER,
  max_depth          INTEGER NOT NULL DEFAULT 2,
  max_steps          INTEGER NOT NULL DEFAULT 64,
  steps_executed     INTEGER NOT NULL DEFAULT 0,
  model_id           TEXT NOT NULL,
  model_blake3       TEXT NOT NULL,
  status             TEXT NOT NULL CHECK (status IN ('running','achieved','not_found','incomplete','rejected')),
  terminal_reason    TEXT,
  flywheel_queued    INTEGER NOT NULL DEFAULT 0,
  started_at_ms      INTEGER NOT NULL,
  duration_ms        INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE receipts (
  receipt_id     TEXT PRIMARY KEY,
  run_id         TEXT NOT NULL REFERENCES episodes(run_id) ON DELETE CASCADE,
  step_idx       INTEGER NOT NULL,
  op             TEXT NOT NULL,
  target_arg     TEXT NOT NULL,
  file_blake3    TEXT,
  truncated      INTEGER NOT NULL DEFAULT 0,
  exit_code      INTEGER NOT NULL,
  raw_payload    TEXT NOT NULL,
  created_at_ms  INTEGER NOT NULL
);
INSERT INTO episodes (
  run_id, repo_id, repo_root, query_kind, target_symbol, language_filter,
  authorized_scopes, result_mode, model_id, model_blake3, status, started_at_ms
) VALUES (
  'hist-run-1', 'repo-1', '${repo}', 'symbols', 'legacySym', 'ts',
  '["."]', 'one', 'm1', 'b1', 'achieved', 100
);
INSERT INTO receipts (
  receipt_id, run_id, step_idx, op, target_arg, truncated, exit_code, raw_payload, created_at_ms
) VALUES (
  'hist-rcpt-1', 'hist-run-1', 0, 'RG_EXACT', '{"scope":"."}', 0, 0, '{"hitCount":0}', 101
);
`,
  });

  const env = makeEnv(home);
  const first = runCli(env, home, 0, [
    'symbols', '--repo', repo, '--scope', '.', '--symbol', 'seedSym', '--db-path', dbPath,
  ]);
  assert.equal(first.status, 'achieved');
  assert.equal(sql(dbPath, 'PRAGMA user_version;'), '7');
  assert.equal(
    sql(dbPath, "SELECT run_id, target_symbol, declarations_only IS NULL FROM episodes WHERE run_id='hist-run-1';"),
    'hist-run-1|legacySym|1',
  );
  assert.equal(
    sql(dbPath, "SELECT receipt_id FROM receipts WHERE receipt_id='hist-rcpt-1';"),
    'hist-rcpt-1',
  );
  assert.equal(
    sql(dbPath, "SELECT instr(sql, '''symbol_list''') > 0 FROM sqlite_master WHERE type='table' AND name='episodes';"),
    '1',
  );

  // Subsequent open hits the user_version=7 fast-path and preserves all rows.
  const second = runCli(env, home, 0, [
    'symbols', '--repo', repo, '--scope', '.', '--symbol', 'seedSym', '--db-path', dbPath,
  ]);
  assert.equal(second.status, 'achieved');
  assert.equal(sql(dbPath, 'PRAGMA user_version;'), '7');
  assert.equal(sql(dbPath, 'SELECT COUNT(*) FROM episodes;'), '3');
  assert.equal(
    sql(dbPath, "SELECT COUNT(*) FROM receipts WHERE receipt_id='hist-rcpt-1';"),
    '1',
  );
});

test('user_version=0 rebuild preserves existing telemetry columns and rows', (t) => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'nn-code-fastpath-tlm-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const repo = join(home, 'repo');
  mkdirSync(repo);
  writeFileSync(join(repo, 'a.ts'), 'export const keepMe = 42;\n');
  const dbPath = join(home, 'state.sqlite3');

  execFileSync('sqlite3', [dbPath], {
    input: `
PRAGMA user_version = 0;
CREATE TABLE episodes (
  run_id             TEXT PRIMARY KEY,
  repo_id            TEXT NOT NULL,
  repo_root          TEXT NOT NULL,
  query_kind         TEXT NOT NULL CHECK (query_kind IN ('symbols','calls','value_flow_origin','value_flow_sink')),
  target_symbol      TEXT NOT NULL,
  language_filter    TEXT NOT NULL,
  authorized_scopes  TEXT NOT NULL,
  result_mode        TEXT NOT NULL CHECK (result_mode IN ('one','all')),
  anchor_file        TEXT,
  anchor_line        INTEGER,
  anchor_col         INTEGER,
  max_depth          INTEGER NOT NULL DEFAULT 2,
  max_steps          INTEGER NOT NULL DEFAULT 64,
  steps_executed     INTEGER NOT NULL DEFAULT 0,
  model_id           TEXT NOT NULL,
  model_blake3       TEXT NOT NULL,
  status             TEXT NOT NULL CHECK (status IN ('running','achieved','not_found','incomplete','rejected')),
  terminal_reason    TEXT,
  flywheel_queued    INTEGER NOT NULL DEFAULT 0,
  started_at_ms      INTEGER NOT NULL,
  duration_ms        INTEGER NOT NULL DEFAULT 0,
  declarations_only  INTEGER CHECK(declarations_only IN (0,1)),
  caller_app         TEXT NOT NULL DEFAULT 'unknown',
  caller_task_id     TEXT,
  binary_version     TEXT NOT NULL DEFAULT 'unknown',
  model_source       TEXT NOT NULL DEFAULT 'unknown',
  error_code         TEXT
);
INSERT INTO episodes (
  run_id, repo_id, repo_root, query_kind, target_symbol, language_filter,
  authorized_scopes, result_mode, model_id, model_blake3, status, started_at_ms,
  caller_app, caller_task_id, binary_version, model_source
) VALUES (
  'tlm-hist-1', 'r1', '${repo}', 'symbols', 'oldSym', 'ts',
  '["."]', 'one', 'm1', 'b1', 'achieved', 200,
  'preserved-app', 'task-99', '0.1.0', 'explicit'
);
`,
  });

  const env = makeEnv(home);
  const res = runCli(env, home, 0, [
    'symbols', '--repo', repo, '--scope', '.', '--symbol', 'keepMe', '--db-path', dbPath,
  ]);
  assert.equal(res.status, 'achieved');
  assert.equal(sql(dbPath, 'PRAGMA user_version;'), '7');
  assert.equal(
    sql(dbPath, "SELECT caller_app, caller_task_id, binary_version, model_source FROM episodes WHERE run_id='tlm-hist-1';"),
    'preserved-app|task-99|0.1.0|explicit',
  );
});

test('oversized RG_EXACT receipt raw_payload is capped <= 65536 bytes while VERIFY_* succeeds', (t) => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'nn-code-fastpath-cap-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const repo = join(home, 'repo');
  mkdirSync(repo);

  // Keep two hits and the bounded snippet, but grow scope fileVersions enough
  // to exercise the 65,536-byte receipt cap without exceeding its version budget.
  for (let i = 0; i < 610; i++) {
    writeFileSync(join(repo, `zero-${String(i).padStart(4, '0')}.ts`), 'export const unrelated = 1;\n');
  }
  const filler = 'x'.repeat(95_000);
  writeFileSync(
    join(repo, 'bundle.ts'),
    `export function bigNeedle() { return 1; }\n// ${filler} bigNeedle\n`,
  );
  const dbPath = join(home, 'state.sqlite3');
  const env = makeEnv(home);

  const res = runCli(env, home, 0, [
    'symbols', '--repo', repo, '--scope', '.', '--symbol', 'bigNeedle', '--result-mode', 'all', '--db-path', dbPath,
  ]);
  assert.equal(res.status, 'achieved');
  assert.ok(
    res.verifiedMatches.some((m) => m.file === 'bundle.ts' && m.line === 1 && m.kind === 'declaration'),
    `expected verified declaration for bigNeedle, got: ${JSON.stringify(res.verifiedMatches)}`,
  );

  const row = sql(
    dbPath,
    "SELECT length(CAST(raw_payload AS BLOB)), truncated, raw_payload FROM receipts WHERE op='RG_EXACT' ORDER BY step_idx ASC LIMIT 1;",
  );
  const firstSep = row.indexOf('|');
  const secondSep = row.indexOf('|', firstSep + 1);
  const byteLen = Number(row.slice(0, firstSep));
  const hitTruncated = Number(row.slice(firstSep + 1, secondSep));
  const payload = JSON.parse(row.slice(secondSep + 1));

  assert.ok(byteLen <= 65_536, `RG_EXACT raw_payload must be <= 65536 bytes, got ${byteLen}`);
  assert.equal(hitTruncated, 0, 'hit truncation column must stay 0 when hits <= RG_HIT_CAP');
  assert.equal(payload.truncated, true);
  assert.equal(payload.payloadTruncated, true);
  assert.ok(payload.originalBytes > 65_536, `expected originalBytes > 65536, got ${payload.originalBytes}`);
  assert.equal(payload.totalHits, 2);
  assert.ok(
    Array.isArray(payload.fileVersions) && payload.fileVersions.some((fv) => fv.file === 'bundle.ts' && fv.version),
    'capped RG_EXACT receipt must preserve fileVersions for VERIFY_*',
  );
});
