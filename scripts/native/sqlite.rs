// Safe zero-dependency FFI wrapper over system libsqlite3 + Unified Single-Table WAL Schema.

use std::ffi::{CStr, CString};
use std::fs;
use std::os::raw::{c_char, c_double, c_int, c_uchar, c_void};
use std::path::Path;
use std::ptr;

#[repr(C)]
pub struct sqlite3 {
    _priv: [u8; 0],
}

#[repr(C)]
pub struct sqlite3_stmt {
    _priv: [u8; 0],
}

type SqliteDestructor = Option<unsafe extern "C" fn(*mut c_void)>;

const SQLITE_OK: c_int = 0;
pub const SQLITE_ROW: c_int = 100;
pub const SQLITE_DONE: c_int = 101;
const SQLITE_NULL: c_int = 5;

// v8 adds decision_counters (deterministic single-candidate aggregation) and blob_snapshots
// (content-addressed Git blob manifest enabling offline flywheel replay after repo deletion).
pub const NN_CODE_SCHEMA_VERSION: i64 = 8;

// Episode query kinds shared by schema generation and migration checks.
// Every value an episodes row may record. Append-only: kinds written by an older
// binary stay legal, and a new read mode is one row here plus EPISODE_QUERY_CHECKS.
pub const EPISODE_QUERY_KINDS: &[&str] = &[
    "symbols",
    "symbol_list",
    "calls",
    "value_flow_origin",
    "value_flow_sink",
    "files",
    "slice",
    "struct",
    "git",
    "diff-impact",
    "locate-read",
    "ast",
    "check",
    "unused",
];

// The CHECK list and the upgrade detector are both derived from EPISODE_QUERY_KINDS
// so a schema and the test that proves it cannot disagree.
fn episode_query_checks() -> String {
    EPISODE_QUERY_KINDS
        .iter()
        .map(|kind| format!("'{kind}'"))
        .collect::<Vec<_>>()
        .join(",")
}

#[link(name = "sqlite3")]
extern "C" {
    fn sqlite3_open_v2(filename: *const c_char, pp_db: *mut *mut sqlite3, flags:c_int, vfs:*const c_char) -> c_int;
    fn sqlite3_close(db: *mut sqlite3) -> c_int;
    fn sqlite3_errmsg(db: *mut sqlite3) -> *const c_char;
    fn sqlite3_busy_timeout(db: *mut sqlite3, ms: c_int) -> c_int;
    fn sqlite3_exec(
        db: *mut sqlite3,
        sql: *const c_char,
        callback: Option<unsafe extern "C" fn(*mut c_void, c_int, *mut *mut c_char, *mut *mut c_char) -> c_int>,
        arg: *mut c_void,
        errmsg: *mut *mut c_char,
    ) -> c_int;
    fn sqlite3_free(ptr: *mut c_void);
    fn sqlite3_prepare_v2(
        db: *mut sqlite3,
        z_sql: *const c_char,
        n_byte: c_int,
        pp_stmt: *mut *mut sqlite3_stmt,
        pz_tail: *mut *const c_char,
    ) -> c_int;
    fn sqlite3_step(stmt: *mut sqlite3_stmt) -> c_int;
    fn sqlite3_finalize(stmt: *mut sqlite3_stmt) -> c_int;
    fn sqlite3_bind_null(stmt: *mut sqlite3_stmt, idx: c_int) -> c_int;
    fn sqlite3_bind_int64(stmt: *mut sqlite3_stmt, idx: c_int, val: i64) -> c_int;
    fn sqlite3_bind_double(stmt: *mut sqlite3_stmt, idx: c_int, val: f64) -> c_int;
    fn sqlite3_bind_text(
        stmt: *mut sqlite3_stmt,
        idx: c_int,
        val: *const c_char,
        n: c_int,
        destructor: SqliteDestructor,
    ) -> c_int;
    fn sqlite3_bind_blob(
        stmt: *mut sqlite3_stmt,
        idx: c_int,
        val: *const c_void,
        n: c_int,
        destructor: SqliteDestructor,
    ) -> c_int;
    fn sqlite3_column_type(stmt: *mut sqlite3_stmt, i_col: c_int) -> c_int;
    fn sqlite3_column_int64(stmt: *mut sqlite3_stmt, i_col: c_int) -> i64;
    fn sqlite3_column_double(stmt: *mut sqlite3_stmt, i_col: c_int) -> c_double;
    fn sqlite3_column_text(stmt: *mut sqlite3_stmt, i_col: c_int) -> *const c_uchar;
    fn sqlite3_column_blob(stmt: *mut sqlite3_stmt, i_col: c_int) -> *const c_void;
    fn sqlite3_column_bytes(stmt: *mut sqlite3_stmt, i_col: c_int) -> c_int;
}

fn sqlite_transient() -> SqliteDestructor {
    unsafe { std::mem::transmute::<isize, SqliteDestructor>(-1isize) }
}

fn episode_columns() -> String {
    const COLUMNS: &str = r#"(
  run_id             TEXT PRIMARY KEY,
  repo_id            TEXT NOT NULL,
  repo_root          TEXT NOT NULL,
  query_kind         TEXT NOT NULL CHECK (query_kind IN (__QUERY_KINDS__)),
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
  declarations_only  INTEGER CHECK(declarations_only IN (0,1))
);"#;
    COLUMNS.replace("__QUERY_KINDS__", &episode_query_checks())
}

// Static half of the schema, before the episodes table.
const DDL_PREFIX: &str = "
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS file_blobs (
  repo_id      TEXT NOT NULL,
  rel_path     TEXT NOT NULL,
  language     TEXT NOT NULL,
  size_bytes   INTEGER NOT NULL,
  mtime_ns     INTEGER NOT NULL,
  blake3_hex   TEXT NOT NULL,
  PRIMARY KEY (repo_id, rel_path)
);

CREATE TABLE IF NOT EXISTS episodes ";
// Static half of the schema, after the episodes table.
const DDL_SUFFIX: &str = "

CREATE TABLE IF NOT EXISTS receipts (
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

CREATE TABLE IF NOT EXISTS site_facts (
  run_id           TEXT NOT NULL REFERENCES episodes(run_id) ON DELETE CASCADE,
  site_key         TEXT NOT NULL,
  rel_path         TEXT NOT NULL,
  line             INTEGER NOT NULL,
  col              INTEGER NOT NULL,
  end_line         INTEGER,
  end_col          INTEGER,
  fact_state       TEXT NOT NULL CHECK (fact_state IN (
                     'rg_unverified',
                     'slice_observed',
                     'verified_match',
                     'verified_non_match',
                     'pending_dep_hop',
                     'blocking_gap',
                     'unrelated_gap'
                   )),
  entity_kind      TEXT,
  linked_symbol    TEXT,
  caller_symbol    TEXT,
  snippet          TEXT,
  slice_meta_json  TEXT,
  gap_code         TEXT,
  hop_depth        INTEGER NOT NULL DEFAULT 0,
  receipt_id       TEXT NOT NULL REFERENCES receipts(receipt_id),
  PRIMARY KEY (run_id, site_key)
);

CREATE TABLE IF NOT EXISTS policy_states (
  run_id       TEXT NOT NULL REFERENCES episodes(run_id) ON DELETE CASCADE,
  boundary_idx INTEGER NOT NULL,
  stats_json   TEXT NOT NULL,
  PRIMARY KEY (run_id, boundary_idx)
);

CREATE TABLE IF NOT EXISTS decision_steps (
  run_id           TEXT NOT NULL REFERENCES episodes(run_id) ON DELETE CASCADE,
  step_idx         INTEGER NOT NULL,
  cand_idx         INTEGER NOT NULL,
  candidate_ref    TEXT NOT NULL,
  op               TEXT NOT NULL,
  target_arg       TEXT NOT NULL,
  features_blob    BLOB NOT NULL,
  model_score      REAL NOT NULL,
  is_selected      INTEGER NOT NULL CHECK (is_selected IN (0,1)),
  gate_refused     TEXT,
  receipt_id       TEXT,
  oracle_allowed   INTEGER,
  oracle_source    TEXT,
  partition_bucket TEXT CHECK (partition_bucket IN ('train','dev','verification')),
  PRIMARY KEY (run_id, step_idx, cand_idx)
);

CREATE TABLE IF NOT EXISTS flywheel_sources (
  run_id         TEXT PRIMARY KEY REFERENCES episodes(run_id) ON DELETE CASCADE,
  source_id      TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS flywheel_cycles (
  cycle_id          INTEGER PRIMARY KEY AUTOINCREMENT,
  checked_at_ms     INTEGER NOT NULL,
  trigger_mode      TEXT NOT NULL,
  queued_before     INTEGER NOT NULL,
  labeled_episodes  INTEGER NOT NULL,
  labeled_groups    INTEGER NOT NULL,
  skipped_mutated   INTEGER NOT NULL,
  train_status      TEXT NOT NULL,
  initial_loss      REAL,
  final_loss        REAL,
  new_train_acc     REAL,
  regressions_total INTEGER,
  promoted          INTEGER NOT NULL DEFAULT 0,
  active_model_hash TEXT,
  duration_ms       INTEGER NOT NULL DEFAULT 0,
  detail_json       TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS flywheel_worktrees (
  run_id TEXT PRIMARY KEY REFERENCES episodes(run_id) ON DELETE CASCADE,
  git_dir TEXT,
  archived_at_ms INTEGER
);

CREATE TABLE IF NOT EXISTS flywheel_replay_failures (
  run_id             TEXT PRIMARY KEY REFERENCES episodes(run_id) ON DELETE CASCADE,
  checked_at_ms      INTEGER NOT NULL,
  error              TEXT NOT NULL,
  recovery_condition TEXT NOT NULL,
  status             TEXT NOT NULL CHECK (status = 'pending_evidence')
);

CREATE TABLE IF NOT EXISTS decision_counters (
  counter_key   TEXT PRIMARY KEY,
  count         INTEGER NOT NULL DEFAULT 0,
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS blob_snapshots (
  run_id        TEXT NOT NULL REFERENCES episodes(run_id) ON DELETE CASCADE,
  rel_path      TEXT NOT NULL,
  sha256_hex    TEXT NOT NULL,
  git_blob_sha1 TEXT NOT NULL,
  PRIMARY KEY (run_id, rel_path)
);

CREATE INDEX IF NOT EXISTS idx_receipts_run ON receipts(run_id, step_idx);
CREATE INDEX IF NOT EXISTS idx_site_facts_run_state ON site_facts(run_id, fact_state);
CREATE INDEX IF NOT EXISTS idx_decision_steps_flywheel ON decision_steps(partition_bucket, oracle_allowed);
CREATE INDEX IF NOT EXISTS idx_flywheel_cycles_time ON flywheel_cycles(checked_at_ms DESC);
";

// The episodes table is generated so its query_kind CHECK list has exactly one
// owner: EPISODE_QUERY_KINDS. A new read mode is one row there, not a second migration.
pub fn single_table_ddl() -> String {
    let mut ddl = String::from(DDL_PREFIX);
    ddl.push_str(&episode_columns());
    ddl.push_str(DDL_SUFFIX);
    ddl
}


pub struct Db {
    raw: *mut sqlite3,
}

impl Db {
    pub fn open_unified(path: &Path) -> Result<Self, String> {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("create db dir {}: {e}", parent.display()))?;
        }
        let db = Self::connect(path, 2 | 4)?; // READWRITE | CREATE
        if db.user_version()? >= NN_CODE_SCHEMA_VERSION && db.episode_upgrades()? == (false, false) {
            db.exec("PRAGMA foreign_keys = ON; PRAGMA synchronous = NORMAL;")?;
            return Ok(db);
        }
        db.exec(&single_table_ddl())?;
        if db.episode_upgrades()? != (false, false) {
            // DROP must not cascade to receipts. This pragma is connection-local
            // and must change outside BEGIN. On failure the unopened Db is dropped.
            db.exec("PRAGMA foreign_keys = OFF")?;
            db.with_tx(|| {
                // Another opener may have completed either upgrade before BEGIN IMMEDIATE.
                let (missing_filter, legacy_kind) = db.episode_upgrades()?;
                if missing_filter {
                    // Unknown for historical rows, not explicit false.
                    db.exec("ALTER TABLE episodes ADD COLUMN declarations_only INTEGER CHECK(declarations_only IN (0,1))")?;
                }
                if legacy_kind {
                    db.rebuild_episodes()?;
                }
                if db.user_version()? < NN_CODE_SCHEMA_VERSION {
                    db.exec(&format!("PRAGMA user_version = {NN_CODE_SCHEMA_VERSION};"))?;
                }
                Ok(())
            })?;
            db.exec("PRAGMA foreign_keys = ON")?;
        } else {
            db.with_tx(|| {
                if db.user_version()? < NN_CODE_SCHEMA_VERSION {
                    db.exec(&format!("PRAGMA user_version = {NN_CODE_SCHEMA_VERSION};"))?;
                }
                Ok(())
            })?;
        }
        Ok(db)
    }

    pub fn user_version(&self) -> Result<i64, String> {
        let st = self.prepare("PRAGMA user_version")?;
        if st.step()? != SQLITE_ROW {
            return Err("failed to read PRAGMA user_version".into());
        }
        Ok(st.col_i64(0))
    }

    pub fn open_readonly(path:&Path) -> Result<Self,String> {
        Self::connect(path, 1) // SQLITE_OPEN_READONLY
    }
    fn connect(path:&Path, flags:c_int) -> Result<Self,String> {
        let c_path = CString::new(path.to_string_lossy().as_bytes())
            .map_err(|_| "invalid nul byte in db path".to_string())?;
        let mut raw: *mut sqlite3 = ptr::null_mut();
        let rc = unsafe { sqlite3_open_v2(c_path.as_ptr(), &mut raw, flags, ptr::null()) };
        if rc != SQLITE_OK || raw.is_null() {
            let msg = if raw.is_null() {
                format!("sqlite3_open failed with code {rc}")
            } else {
                let s = unsafe { CStr::from_ptr(sqlite3_errmsg(raw)) }.to_string_lossy().into_owned();
                unsafe { sqlite3_close(raw) };
                s
            };
            return Err(msg);
        }
        unsafe { sqlite3_busy_timeout(raw, 5000) };
        Ok(Db {raw})
    }

    fn episode_upgrades(&self) -> Result<(bool, bool), String> {
        // Generator and detector both read EPISODE_QUERY_KINDS, so a kind accepted by
        // record_scan cannot be missing from the detector that rebuilds a stale CHECK.
        let stale_kind = EPISODE_QUERY_KINDS
            .iter()
            .map(|kind| format!("instr(sql, '''{kind}''') = 0"))
            .collect::<Vec<_>>()
            .join(" OR ");
        let st = self.prepare(&format!(
            "SELECT NOT EXISTS (SELECT 1 FROM pragma_table_info('episodes') WHERE name='declarations_only'),
                    {stale_kind}
             FROM sqlite_master WHERE type='table' AND name='episodes'",
        ))?;
        if st.step()? != SQLITE_ROW {
            return Err("missing episodes schema".into());
        }
        Ok((st.col_i64(0) != 0, st.col_i64(1) != 0))
    }

    fn rebuild_episodes(&self) -> Result<(), String> {
        let mut objects = Vec::new();
        {
            let st = self.prepare(
                "SELECT sql FROM sqlite_master WHERE tbl_name='episodes'
                 AND type IN ('index','trigger') AND sql IS NOT NULL ORDER BY rowid",
            )?;
            while st.step()? == SQLITE_ROW {
                objects.push(st.col_text(0));
            }
        }
        // Preserve any additive telemetry columns already present on episodes.
        const EXTRA_EPISODE_COLUMNS: &[(&str, &str)] = &[
            ("caller_app", "TEXT NOT NULL DEFAULT 'unknown'"),
            ("caller_task_id", "TEXT"),
            ("binary_version", "TEXT NOT NULL DEFAULT 'unknown'"),
            ("model_source", "TEXT NOT NULL DEFAULT 'unknown'"),
            ("error_code", "TEXT"),
        ];
        let mut preserved_extra = Vec::new();
        {
            let st = self.prepare("SELECT name FROM pragma_table_info('episodes')")?;
            let mut existing = Vec::new();
            while st.step()? == SQLITE_ROW {
                existing.push(st.col_text(0));
            }
            for &(name, ddl) in EXTRA_EPISODE_COLUMNS {
                if existing.iter().any(|c| c == name) {
                    preserved_extra.push((name, ddl));
                }
            }
        }
        self.exec(&format!("CREATE TABLE episodes_new {}", episode_columns()))?;
        const COLUMNS: &str = "rowid, run_id, repo_id, repo_root, query_kind, target_symbol,
            language_filter, authorized_scopes, result_mode, anchor_file, anchor_line, anchor_col,
            max_depth, max_steps, steps_executed, model_id, model_blake3, status, terminal_reason,
            flywheel_queued, started_at_ms, duration_ms, declarations_only";
        let mut cols = String::from(COLUMNS);
        for &(name, ddl) in &preserved_extra {
            self.exec(&format!("ALTER TABLE episodes_new ADD COLUMN {name} {ddl}"))?;
            cols.push_str(", ");
            cols.push_str(name);
        }
        self.exec(&format!("INSERT INTO episodes_new ({cols}) SELECT {cols} FROM episodes;
                            DROP TABLE episodes;
                            ALTER TABLE episodes_new RENAME TO episodes;"))?;
        for sql in objects {
            self.prepare(&sql)?.exec_done()?;
        }
        if self.prepare("PRAGMA foreign_key_check")?.step()? == SQLITE_ROW {
            return Err("foreign key violation during episodes migration".into());
        }
        Ok(())
    }

    pub fn last_error(&self) -> String {
        unsafe { CStr::from_ptr(sqlite3_errmsg(self.raw)) }
            .to_string_lossy()
            .into_owned()
    }

    pub fn exec(&self, sql: &str) -> Result<(), String> {
        let c_sql = CString::new(sql).map_err(|_| "nul byte in sql".to_string())?;
        let mut err_ptr: *mut c_char = ptr::null_mut();
        let rc = unsafe { sqlite3_exec(self.raw, c_sql.as_ptr(), None, ptr::null_mut(), &mut err_ptr) };
        if rc != SQLITE_OK {
            let msg = if !err_ptr.is_null() {
                let s = unsafe { CStr::from_ptr(err_ptr) }.to_string_lossy().into_owned();
                unsafe { sqlite3_free(err_ptr as *mut c_void) };
                s
            } else {
                self.last_error()
            };
            return Err(format!("sqlite exec error ({rc}): {msg}"));
        }
        Ok(())
    }

    pub fn prepare(&self, sql: &str) -> Result<Stmt<'_>, String> {
        let mut stmt: *mut sqlite3_stmt = ptr::null_mut();
        let rc = unsafe {
            sqlite3_prepare_v2(
                self.raw,
                sql.as_ptr() as *const c_char,
                sql.len() as c_int,
                &mut stmt,
                ptr::null_mut(),
            )
        };
        if rc != SQLITE_OK || stmt.is_null() {
            return Err(format!("sqlite prepare error ({rc}): {} [sql: {sql}]", self.last_error()));
        }
        Ok(Stmt { db: self, raw: stmt })
    }

    pub fn with_tx<T, F: FnOnce() -> Result<T, String>>(&self, f: F) -> Result<T, String> {
        self.exec("BEGIN IMMEDIATE;")?;
        match f() {
            Ok(val) => {
                self.exec("COMMIT;")?;
                Ok(val)
            }
            Err(e) => {
                let _ = self.exec("ROLLBACK;");
                Err(e)
            }
        }
    }
}

impl Drop for Db {
    fn drop(&mut self) {
        if !self.raw.is_null() {
            unsafe { sqlite3_close(self.raw) };
            self.raw = ptr::null_mut();
        }
    }
}

pub struct Stmt<'a> {
    db: &'a Db,
    raw: *mut sqlite3_stmt,
}

impl<'a> Stmt<'a> {
    pub fn bind_null(&self, idx: i32) -> Result<&Self, String> {
        let rc = unsafe { sqlite3_bind_null(self.raw, idx) };
        if rc != SQLITE_OK {
            return Err(format!("bind_null({idx}) failed: {}", self.db.last_error()));
        }
        Ok(self)
    }

    pub fn bind_i64(&self, idx: i32, val: i64) -> Result<&Self, String> {
        let rc = unsafe { sqlite3_bind_int64(self.raw, idx, val) };
        if rc != SQLITE_OK {
            return Err(format!("bind_i64({idx}) failed: {}", self.db.last_error()));
        }
        Ok(self)
    }

    pub fn bind_opt_i64(&self, idx: i32, val: Option<i64>) -> Result<&Self, String> {
        match val {
            Some(v) => self.bind_i64(idx, v),
            None => self.bind_null(idx),
        }
    }

    pub fn bind_f64(&self, idx: i32, val: f64) -> Result<&Self, String> {
        let rc = unsafe { sqlite3_bind_double(self.raw, idx, val) };
        if rc != SQLITE_OK {
            return Err(format!("bind_f64({idx}) failed: {}", self.db.last_error()));
        }
        Ok(self)
    }

    pub fn bind_opt_f64(&self, idx: i32, val: Option<f64>) -> Result<&Self, String> {
        match val {
            Some(v) => self.bind_f64(idx, v),
            None => self.bind_null(idx),
        }
    }

    pub fn bind_text(&self, idx: i32, val: &str) -> Result<&Self, String> {
        let rc = unsafe {
            sqlite3_bind_text(
                self.raw,
                idx,
                val.as_ptr() as *const c_char,
                val.len() as c_int,
                sqlite_transient(),
            )
        };
        if rc != SQLITE_OK {
            return Err(format!("bind_text({idx}) failed: {}", self.db.last_error()));
        }
        Ok(self)
    }

    pub fn bind_opt_text(&self, idx: i32, val: Option<&str>) -> Result<&Self, String> {
        match val {
            Some(v) => self.bind_text(idx, v),
            None => self.bind_null(idx),
        }
    }

    pub fn bind_blob(&self, idx: i32, val: &[u8]) -> Result<&Self, String> {
        let rc = unsafe {
            sqlite3_bind_blob(
                self.raw,
                idx,
                val.as_ptr() as *const c_void,
                val.len() as c_int,
                sqlite_transient(),
            )
        };
        if rc != SQLITE_OK {
            return Err(format!("bind_blob({idx}) failed: {}", self.db.last_error()));
        }
        Ok(self)
    }

    pub fn step(&self) -> Result<c_int, String> {
        let rc = unsafe { sqlite3_step(self.raw) };
        if rc == SQLITE_ROW || rc == SQLITE_DONE {
            Ok(rc)
        } else {
            Err(format!("sqlite3_step failed ({rc}): {}", self.db.last_error()))
        }
    }

    pub fn exec_done(&self) -> Result<(), String> {
        let rc = self.step()?;
        if rc == SQLITE_DONE || rc == SQLITE_ROW {
            Ok(())
        } else {
            Err(format!("unexpected step result {rc}"))
        }
    }

    pub fn col_is_null(&self, idx: i32) -> bool {
        unsafe { sqlite3_column_type(self.raw, idx) == SQLITE_NULL }
    }

    pub fn col_i64(&self, idx: i32) -> i64 {
        unsafe { sqlite3_column_int64(self.raw, idx) }
    }

    pub fn col_opt_i64(&self, idx: i32) -> Option<i64> {
        if self.col_is_null(idx) {
            None
        } else {
            Some(self.col_i64(idx))
        }
    }

    pub fn col_f64(&self, idx: i32) -> f64 {
        unsafe { sqlite3_column_double(self.raw, idx) }
    }

    pub fn col_opt_f64(&self, idx: i32) -> Option<f64> {
        if self.col_is_null(idx) {
            None
        } else {
            Some(self.col_f64(idx))
        }
    }

    pub fn col_text(&self, idx: i32) -> String {
        if self.col_is_null(idx) {
            return String::new();
        }
        unsafe {
            let ptr = sqlite3_column_text(self.raw, idx);
            let len = sqlite3_column_bytes(self.raw, idx);
            if ptr.is_null() || len <= 0 {
                String::new()
            } else {
                let slice = std::slice::from_raw_parts(ptr, len as usize);
                String::from_utf8_lossy(slice).into_owned()
            }
        }
    }

    pub fn col_opt_text(&self, idx: i32) -> Option<String> {
        if self.col_is_null(idx) {
            None
        } else {
            Some(self.col_text(idx))
        }
    }

    pub fn col_blob(&self, idx: i32) -> Vec<u8> {
        if self.col_is_null(idx) {
            return Vec::new();
        }
        unsafe {
            let ptr = sqlite3_column_blob(self.raw, idx) as *const u8;
            let len = sqlite3_column_bytes(self.raw, idx);
            if ptr.is_null() || len <= 0 {
                Vec::new()
            } else {
                std::slice::from_raw_parts(ptr, len as usize).to_vec()
            }
        }
    }
}

impl<'a> Drop for Stmt<'a> {
    fn drop(&mut self) {
        if !self.raw.is_null() {
            unsafe { sqlite3_finalize(self.raw) };
            self.raw = ptr::null_mut();
        }
    }
}
