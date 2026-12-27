//! Selective SQLite WAL persistence for `nn-daemon` (`<data-dir>/state.sqlite3`).
//!
//! Stores ONLY:
//! - Executed action `episodes`
//! - `decision_steps` (numeric `features[64]`, `cand_id`, `legal`, `gold_idx` for Teacher flywheel)
//! - `flywheel_cycles` (5-gate training & promotion audit trail)
//! - `event_receipts` (allowlisted metadata hashes for subscribed semantic events)
//!
//! NEVER persists passive screen text, chat messages, full AX trees, or OCR dumps.

use crate::sha256::short_id_hex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::ffi::{CStr, CString};
use std::fs;
use std::os::raw::{c_char, c_double, c_int, c_void};
use std::path::Path;
use std::ptr;

#[repr(C)]
struct sqlite3 {
    _private: [u8; 0],
}

#[repr(C)]
struct sqlite3_stmt {
    _private: [u8; 0],
}

const SQLITE_OK: c_int = 0;
const SQLITE_ROW: c_int = 100;
const SQLITE_DONE: c_int = 101;
const SQLITE_OPEN_READWRITE: c_int = 0x0000_0002;
const SQLITE_OPEN_CREATE: c_int = 0x0000_0004;
const SQLITE_OPEN_FULLMUTEX: c_int = 0x0001_0000;

const SQLITE_INTEGER: c_int = 1;
const SQLITE_FLOAT: c_int = 2;
const SQLITE_TEXT: c_int = 3;
const SQLITE_NULL: c_int = 5;

type SqliteDestructor = Option<unsafe extern "C" fn(*mut c_void)>;

fn sqlite_transient() -> SqliteDestructor {
    // SAFETY: SQLITE_TRANSIENT is defined as ((sqlite3_destructor_type)-1) in sqlite3.h.
    unsafe { std::mem::transmute::<isize, SqliteDestructor>(-1isize) }
}

#[link(name = "sqlite3")]
extern "C" {
    fn sqlite3_open_v2(
        filename: *const c_char,
        pp_db: *mut *mut sqlite3,
        flags: c_int,
        z_vfs: *const c_char,
    ) -> c_int;
    fn sqlite3_close_v2(db: *mut sqlite3) -> c_int;
    fn sqlite3_exec(
        db: *mut sqlite3,
        sql: *const c_char,
        callback: Option<
            unsafe extern "C" fn(*mut c_void, c_int, *mut *mut c_char, *mut *mut c_char) -> c_int,
        >,
        arg: *mut c_void,
        errmsg: *mut *mut c_char,
    ) -> c_int;
    fn sqlite3_free(ptr: *mut c_void);
    fn sqlite3_errmsg(db: *mut sqlite3) -> *const c_char;
    fn sqlite3_busy_timeout(db: *mut sqlite3, ms: c_int) -> c_int;
    fn sqlite3_last_insert_rowid(db: *mut sqlite3) -> i64;
    fn sqlite3_changes(db: *mut sqlite3) -> c_int;
    fn sqlite3_prepare_v2(
        db: *mut sqlite3,
        z_sql: *const c_char,
        n_byte: c_int,
        pp_stmt: *mut *mut sqlite3_stmt,
        pz_tail: *mut *const c_char,
    ) -> c_int;
    fn sqlite3_step(stmt: *mut sqlite3_stmt) -> c_int;
    fn sqlite3_finalize(stmt: *mut sqlite3_stmt) -> c_int;
    fn sqlite3_bind_int64(stmt: *mut sqlite3_stmt, idx: c_int, val: i64) -> c_int;
    fn sqlite3_bind_double(stmt: *mut sqlite3_stmt, idx: c_int, val: c_double) -> c_int;
    fn sqlite3_bind_null(stmt: *mut sqlite3_stmt, idx: c_int) -> c_int;
    fn sqlite3_bind_text(
        stmt: *mut sqlite3_stmt,
        idx: c_int,
        val: *const c_char,
        n: c_int,
        destructor: SqliteDestructor,
    ) -> c_int;
    fn sqlite3_column_count(stmt: *mut sqlite3_stmt) -> c_int;
    fn sqlite3_column_type(stmt: *mut sqlite3_stmt, i_col: c_int) -> c_int;
    fn sqlite3_column_int64(stmt: *mut sqlite3_stmt, i_col: c_int) -> i64;
    fn sqlite3_column_double(stmt: *mut sqlite3_stmt, i_col: c_int) -> c_double;
    fn sqlite3_column_text(stmt: *mut sqlite3_stmt, i_col: c_int) -> *const u8;
    fn sqlite3_column_bytes(stmt: *mut sqlite3_stmt, i_col: c_int) -> c_int;
}

const DAEMON_DDL: &str = "
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS episodes (
  run_id             TEXT PRIMARY KEY,
  domain             TEXT NOT NULL,
  source_family      TEXT NOT NULL,
  split_bucket       TEXT NOT NULL CHECK (split_bucket IN ('runtime','train','dev','verification')),
  goal_kind          TEXT NOT NULL,
  goal_hash          TEXT NOT NULL,
  status             TEXT NOT NULL,
  stop_reason        TEXT,
  bound_model_digest TEXT NOT NULL,
  step_count         INTEGER NOT NULL DEFAULT 1,
  created_at_ms      INTEGER NOT NULL,
  updated_at_ms      INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS decision_steps (
  decision_id        INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id             TEXT NOT NULL REFERENCES episodes(run_id) ON DELETE CASCADE,
  step_idx           INTEGER NOT NULL,
  source_family      TEXT NOT NULL,
  split_bucket       TEXT NOT NULL CHECK (split_bucket IN ('train','dev','verification')),
  is_anchor          INTEGER NOT NULL DEFAULT 0,
  bound_model_digest TEXT NOT NULL,
  chosen_idx         INTEGER NOT NULL,
  chosen_op          TEXT NOT NULL,
  chosen_elem_key    TEXT NOT NULL,
  candidates_json    TEXT NOT NULL,
  gold_idx           INTEGER NOT NULL,
  label_status       TEXT NOT NULL CHECK (label_status IN ('labeled','unlabeled','rejected')),
  label_reason       TEXT NOT NULL,
  created_at_ms      INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS flywheel_cycles (
  cycle_id               TEXT PRIMARY KEY,
  started_at_ms          INTEGER NOT NULL,
  finished_at_ms         INTEGER NOT NULL,
  prior_model_digest     TEXT NOT NULL,
  candidate_model_digest TEXT NOT NULL,
  train_groups           INTEGER NOT NULL,
  dev_groups             INTEGER NOT NULL,
  verification_groups    INTEGER NOT NULL,
  collision_count        INTEGER NOT NULL,
  prior_anchor_acc       REAL NOT NULL,
  cand_anchor_acc        REAL NOT NULL,
  prior_verif_acc        REAL NOT NULL,
  cand_verif_acc         REAL NOT NULL,
  reload_parity_ok       INTEGER NOT NULL,
  cas_ok                 INTEGER NOT NULL,
  outcome                TEXT NOT NULL,
  reason                 TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS event_receipts (
  seq           INTEGER PRIMARY KEY,
  domain        TEXT NOT NULL,
  event_kind    TEXT NOT NULL,
  target_id     TEXT,
  epoch         INTEGER NOT NULL,
  receipt_hash  TEXT NOT NULL,
  meta_json     TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_decision_steps_label ON decision_steps(label_status, split_bucket);
CREATE INDEX IF NOT EXISTS idx_event_receipts_domain ON event_receipts(domain, seq DESC);
CREATE INDEX IF NOT EXISTS idx_flywheel_cycles_time ON flywheel_cycles(started_at_ms DESC);

CREATE TABLE IF NOT EXISTS session_routes (
  session_id         TEXT PRIMARY KEY,
  app_bundle_id      TEXT NOT NULL,
  app_display_name   TEXT NOT NULL,
  session_title      TEXT NOT NULL,
  search_query       TEXT,
  project            TEXT,
  conversation_id    TEXT,
  sidebar_element_id TEXT,
  match_mode         TEXT NOT NULL DEFAULT 'contains' CHECK (match_mode IN ('exact','contains')),
  created_at_ms      INTEGER NOT NULL,
  updated_at_ms      INTEGER NOT NULL,
  one_shot           INTEGER NOT NULL DEFAULT 0,
  ttl_sec            INTEGER NOT NULL DEFAULT 86400,
  expires_at_ms      INTEGER
);

CREATE INDEX IF NOT EXISTS idx_session_routes_app ON session_routes(app_bundle_id, updated_at_ms DESC);
";

/// Allowlist of non-sensitive metadata keys permitted inside `event_receipts.meta_json`.
/// Any passive text field (`text`, `replyText`, `message`, `body`, `prompt`, `axTree`, etc.)
/// is strictly stripped and hashed into `receipt_hash` instead.
const RECEIPT_META_ALLOWLIST: &[&str] = &[
    "state",
    "prevState",
    "reason",
    "source",
    "optionCount",
    "mentionCount",
    "unreadDelta",
    "windowId",
    "errorCode",
    "bundleId",
    "hasStop",
    "hasCopy",
    "notification",
    "op",
    "status",
    "qualityStatus",
    "interactiveCount",
    "folderAttached",
    "method",
    "sessionId",
    "deliveryId",
    "delivered",
    "focusMethod",
    "verifiedBy",
    "oneShot",
    "consumed",
];

#[derive(Clone, Debug)]
pub enum SqlParam {
    Null,
    Int(i64),
    Float(f64),
    Text(String),
}

impl SqlParam {
    pub fn as_i64(&self) -> i64 {
        match self {
            SqlParam::Int(v) => *v,
            SqlParam::Float(v) => *v as i64,
            SqlParam::Text(s) => s.parse::<i64>().unwrap_or(0),
            SqlParam::Null => 0,
        }
    }

    pub fn as_str(&self) -> &str {
        match self {
            SqlParam::Text(s) => s.as_str(),
            _ => "",
        }
    }
}

#[derive(Clone, Debug)]
pub struct StoredLabeledStep {
    pub decision_id: i64,
    pub split_bucket: String,
    pub is_anchor: bool,
    pub candidates_json: String,
    pub gold_idx: i64,
}

#[derive(Clone, Debug)]
pub struct EpisodeRecord {
    pub run_id: String,
    pub domain: String,
    pub source_family: String,
    pub split_bucket: String,
    pub goal_kind: String,
    pub goal_hash: String,
    pub status: String,
    pub stop_reason: String,
    pub bound_model_digest: String,
    pub step_count: i64,
    pub timestamp_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionRouteRecord {
    pub session_id: String,
    pub app_bundle_id: String,
    pub app_display_name: String,
    pub session_title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub search_query: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conversation_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sidebar_element_id: Option<String>,
    pub match_mode: String,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    pub one_shot: bool,
    pub ttl_sec: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at_ms: Option<i64>,
}

impl SessionRouteRecord {
    pub fn is_expired(&self, now_ms: i64) -> bool {
        matches!(self.expires_at_ms, Some(exp) if exp <= now_ms)
    }
}

#[derive(Clone, Debug)]
pub struct FlywheelCycleRecord {
    pub cycle_id: String,
    pub started_at_ms: i64,
    pub finished_at_ms: i64,
    pub prior_model_digest: String,
    pub candidate_model_digest: String,
    pub train_groups: i64,
    pub dev_groups: i64,
    pub verification_groups: i64,
    pub collision_count: i64,
    pub prior_anchor_acc: f64,
    pub cand_anchor_acc: f64,
    pub prior_verif_acc: f64,
    pub cand_verif_acc: f64,
    pub reload_parity_ok: bool,
    pub cas_ok: bool,
    pub outcome: String,
    pub reason: String,
}

pub struct DaemonStore {
    raw: *mut sqlite3,
}

// SAFETY: Opened with SQLITE_OPEN_FULLMUTEX and always wrapped in Mutex<DaemonStore>.
unsafe impl Send for DaemonStore {}

impl DaemonStore {
    pub fn open(path: &Path) -> Result<Self, String> {
        if let Some(parent) = path.parent() {
            if !parent.as_os_str().is_empty() {
                fs::create_dir_all(parent)
                    .map_err(|e| format!("create daemon db dir {}: {e}", parent.display()))?;
            }
        }
        let c_path = CString::new(path.to_string_lossy().as_bytes())
            .map_err(|_| "nul byte in daemon db path".to_string())?;
        let mut raw: *mut sqlite3 = ptr::null_mut();
        let flags = SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_FULLMUTEX;
        let rc = unsafe { sqlite3_open_v2(c_path.as_ptr(), &mut raw, flags, ptr::null()) };
        if rc != SQLITE_OK || raw.is_null() {
            let msg = if raw.is_null() {
                format!("sqlite3_open_v2 failed ({rc})")
            } else {
                let s = unsafe { CStr::from_ptr(sqlite3_errmsg(raw)) }
                    .to_string_lossy()
                    .into_owned();
                unsafe { sqlite3_close_v2(raw) };
                s
            };
            return Err(msg);
        }
        unsafe { sqlite3_busy_timeout(raw, 5000) };
        let store = Self { raw };
        store.exec(DAEMON_DDL)?;
        store.migrate_session_routes_schema()?;
        Ok(store)
    }

    fn migrate_session_routes_schema(&self) -> Result<(), String> {
        let rows = self.query_params("PRAGMA table_info(session_routes)", &[])?;
        let mut cols = std::collections::HashSet::new();
        for row in rows {
            if let Some(name) = row.get(1) {
                cols.insert(name.as_str().to_string());
            }
        }
        if !cols.contains("one_shot") {
            self.exec("ALTER TABLE session_routes ADD COLUMN one_shot INTEGER NOT NULL DEFAULT 0")?;
        }
        if !cols.contains("ttl_sec") {
            self.exec("ALTER TABLE session_routes ADD COLUMN ttl_sec INTEGER NOT NULL DEFAULT 86400")?;
        }
        if !cols.contains("expires_at_ms") {
            self.exec("ALTER TABLE session_routes ADD COLUMN expires_at_ms INTEGER")?;
        }
        self.exec(
            "CREATE INDEX IF NOT EXISTS idx_session_routes_expires ON session_routes(expires_at_ms)",
        )?;
        Ok(())
    }

    fn last_error(&self) -> String {
        unsafe { CStr::from_ptr(sqlite3_errmsg(self.raw)) }
            .to_string_lossy()
            .into_owned()
    }

    pub fn exec(&self, sql: &str) -> Result<(), String> {
        let c_sql = CString::new(sql).map_err(|_| "nul byte in sql".to_string())?;
        let mut err_ptr: *mut c_char = ptr::null_mut();
        let rc = unsafe {
            sqlite3_exec(self.raw, c_sql.as_ptr(), None, ptr::null_mut(), &mut err_ptr)
        };
        if rc != SQLITE_OK {
            let msg = if !err_ptr.is_null() {
                let s = unsafe { CStr::from_ptr(err_ptr) }.to_string_lossy().into_owned();
                unsafe { sqlite3_free(err_ptr as *mut c_void) };
                s
            } else {
                self.last_error()
            };
            return Err(format!("sqlite exec ({rc}): {msg}"));
        }
        Ok(())
    }

    fn execute_params(&self, sql: &str, params: &[SqlParam]) -> Result<i64, String> {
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
            return Err(format!("sqlite prepare ({rc}): {}", self.last_error()));
        }
        let result = (|| {
            for (i, p) in params.iter().enumerate() {
                let idx = (i + 1) as c_int;
                let brc = match p {
                    SqlParam::Null => unsafe { sqlite3_bind_null(stmt, idx) },
                    SqlParam::Int(v) => unsafe { sqlite3_bind_int64(stmt, idx, *v) },
                    SqlParam::Float(v) => unsafe { sqlite3_bind_double(stmt, idx, *v) },
                    SqlParam::Text(s) => unsafe {
                        sqlite3_bind_text(
                            stmt,
                            idx,
                            s.as_ptr() as *const c_char,
                            s.len() as c_int,
                            sqlite_transient(),
                        )
                    },
                };
                if brc != SQLITE_OK {
                    return Err(format!("sqlite bind({idx}) ({brc}): {}", self.last_error()));
                }
            }
            let src = unsafe { sqlite3_step(stmt) };
            if src != SQLITE_DONE && src != SQLITE_ROW {
                return Err(format!("sqlite step ({src}): {}", self.last_error()));
            }
            Ok(unsafe { sqlite3_last_insert_rowid(self.raw) })
        })();
        unsafe { sqlite3_finalize(stmt) };
        result
    }

    fn query_params(&self, sql: &str, params: &[SqlParam]) -> Result<Vec<Vec<SqlParam>>, String> {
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
            return Err(format!("sqlite prepare ({rc}): {}", self.last_error()));
        }
        let result = (|| {
            for (i, p) in params.iter().enumerate() {
                let idx = (i + 1) as c_int;
                let brc = match p {
                    SqlParam::Null => unsafe { sqlite3_bind_null(stmt, idx) },
                    SqlParam::Int(v) => unsafe { sqlite3_bind_int64(stmt, idx, *v) },
                    SqlParam::Float(v) => unsafe { sqlite3_bind_double(stmt, idx, *v) },
                    SqlParam::Text(s) => unsafe {
                        sqlite3_bind_text(
                            stmt,
                            idx,
                            s.as_ptr() as *const c_char,
                            s.len() as c_int,
                            sqlite_transient(),
                        )
                    },
                };
                if brc != SQLITE_OK {
                    return Err(format!("sqlite bind({idx}) ({brc}): {}", self.last_error()));
                }
            }
            let col_count = unsafe { sqlite3_column_count(stmt) };
            let mut rows = Vec::new();
            loop {
                let src = unsafe { sqlite3_step(stmt) };
                if src == SQLITE_DONE {
                    break;
                }
                if src != SQLITE_ROW {
                    return Err(format!("sqlite query step ({src}): {}", self.last_error()));
                }
                let mut row = Vec::with_capacity(col_count as usize);
                for c in 0..col_count {
                    let ty = unsafe { sqlite3_column_type(stmt, c) };
                    let val = match ty {
                        SQLITE_INTEGER => SqlParam::Int(unsafe { sqlite3_column_int64(stmt, c) }),
                        SQLITE_FLOAT => SqlParam::Float(unsafe { sqlite3_column_double(stmt, c) }),
                        SQLITE_TEXT => {
                            let ptr = unsafe { sqlite3_column_text(stmt, c) };
                            let len = unsafe { sqlite3_column_bytes(stmt, c) };
                            if ptr.is_null() || len <= 0 {
                                SqlParam::Text(String::new())
                            } else {
                                let slice = unsafe { std::slice::from_raw_parts(ptr, len as usize) };
                                SqlParam::Text(String::from_utf8_lossy(slice).into_owned())
                            }
                        }
                        SQLITE_NULL | _ => SqlParam::Null,
                    };
                    row.push(val);
                }
                rows.push(row);
            }
            Ok(rows)
        })();
        unsafe { sqlite3_finalize(stmt) };
        result
    }

    pub fn record_episode(&self, ep: &EpisodeRecord) -> Result<(), String> {
        self.execute_params(
            "INSERT OR REPLACE INTO episodes (
                run_id, domain, source_family, split_bucket, goal_kind, goal_hash,
                status, stop_reason, bound_model_digest, step_count, created_at_ms, updated_at_ms
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            &[
                SqlParam::Text(ep.run_id.clone()),
                SqlParam::Text(ep.domain.clone()),
                SqlParam::Text(ep.source_family.clone()),
                SqlParam::Text(ep.split_bucket.clone()),
                SqlParam::Text(ep.goal_kind.clone()),
                SqlParam::Text(ep.goal_hash.clone()),
                SqlParam::Text(ep.status.clone()),
                SqlParam::Text(ep.stop_reason.clone()),
                SqlParam::Text(ep.bound_model_digest.clone()),
                SqlParam::Int(ep.step_count),
                SqlParam::Int(ep.timestamp_ms),
                SqlParam::Int(ep.timestamp_ms),
            ],
        )?;
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    pub fn insert_decision_step(
        &self,
        run_id: &str,
        step_idx: i64,
        source_family: &str,
        split_bucket: &str,
        is_anchor: bool,
        bound_model_digest: &str,
        chosen_idx: i64,
        chosen_op: &str,
        chosen_elem_key: &str,
        candidates_json: &str,
        gold_idx: i64,
        label_reason: &str,
        created_at_ms: i64,
    ) -> Result<i64, String> {
        self.execute_params(
            "INSERT INTO decision_steps (
                run_id, step_idx, source_family, split_bucket, is_anchor,
                bound_model_digest, chosen_idx, chosen_op, chosen_elem_key,
                candidates_json, gold_idx, label_status, label_reason, created_at_ms
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'labeled', ?, ?)",
            &[
                SqlParam::Text(run_id.to_string()),
                SqlParam::Int(step_idx),
                SqlParam::Text(source_family.to_string()),
                SqlParam::Text(split_bucket.to_string()),
                SqlParam::Int(if is_anchor { 1 } else { 0 }),
                SqlParam::Text(bound_model_digest.to_string()),
                SqlParam::Int(chosen_idx),
                SqlParam::Text(chosen_op.to_string()),
                SqlParam::Text(chosen_elem_key.to_string()),
                SqlParam::Text(candidates_json.to_string()),
                SqlParam::Int(gold_idx),
                SqlParam::Text(label_reason.to_string()),
                SqlParam::Int(created_at_ms),
            ],
        )
    }

    pub fn load_labeled_steps(&self) -> Result<Vec<StoredLabeledStep>, String> {
        let rows = self.query_params(
            "SELECT decision_id, split_bucket, is_anchor, candidates_json, gold_idx
             FROM decision_steps
             WHERE label_status = 'labeled' AND gold_idx >= 0
             ORDER BY decision_id ASC",
            &[],
        )?;
        let mut out = Vec::with_capacity(rows.len());
        for r in rows {
            if r.len() < 5 {
                continue;
            }
            out.push(StoredLabeledStep {
                decision_id: r[0].as_i64(),
                split_bucket: r[1].as_str().to_string(),
                is_anchor: r[2].as_i64() != 0,
                candidates_json: r[3].as_str().to_string(),
                gold_idx: r[4].as_i64(),
            });
        }
        Ok(out)
    }

    pub fn record_flywheel_cycle(&self, c: &FlywheelCycleRecord) -> Result<(), String> {
        self.execute_params(
            "INSERT INTO flywheel_cycles (
                cycle_id, started_at_ms, finished_at_ms, prior_model_digest, candidate_model_digest,
                train_groups, dev_groups, verification_groups, collision_count,
                prior_anchor_acc, cand_anchor_acc, prior_verif_acc, cand_verif_acc,
                reload_parity_ok, cas_ok, outcome, reason
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            &[
                SqlParam::Text(c.cycle_id.clone()),
                SqlParam::Int(c.started_at_ms),
                SqlParam::Int(c.finished_at_ms),
                SqlParam::Text(c.prior_model_digest.clone()),
                SqlParam::Text(c.candidate_model_digest.clone()),
                SqlParam::Int(c.train_groups),
                SqlParam::Int(c.dev_groups),
                SqlParam::Int(c.verification_groups),
                SqlParam::Int(c.collision_count),
                SqlParam::Float(c.prior_anchor_acc),
                SqlParam::Float(c.cand_anchor_acc),
                SqlParam::Float(c.prior_verif_acc),
                SqlParam::Float(c.cand_verif_acc),
                SqlParam::Int(if c.reload_parity_ok { 1 } else { 0 }),
                SqlParam::Int(if c.cas_ok { 1 } else { 0 }),
                SqlParam::Text(c.outcome.clone()),
                SqlParam::Text(c.reason.clone()),
            ],
        )?;
        Ok(())
    }

    /// Persist a sanitized receipt for a subscribed semantic event.
    /// Raw text payloads are hashed into `receipt_hash` and stripped from `meta_json`.
    pub fn record_event_receipt(
        &self,
        seq: u64,
        domain: &str,
        event_kind: &str,
        target_id: Option<&str>,
        epoch: u64,
        raw_payload: &Value,
        created_at_ms: i64,
    ) -> Result<(), String> {
        let receipt_hash = short_id_hex(raw_payload.to_string().as_bytes());
        let meta = sanitize_receipt_meta(raw_payload);
        let meta_json = meta.to_string();
        self.execute_params(
            "INSERT OR REPLACE INTO event_receipts (
                seq, domain, event_kind, target_id, epoch, receipt_hash, meta_json, created_at_ms
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            &[
                SqlParam::Int(seq as i64),
                SqlParam::Text(domain.to_string()),
                SqlParam::Text(event_kind.to_string()),
                match target_id {
                    Some(t) => SqlParam::Text(t.to_string()),
                    None => SqlParam::Null,
                },
                SqlParam::Int(epoch as i64),
                SqlParam::Text(receipt_hash),
                SqlParam::Text(meta_json),
                SqlParam::Int(created_at_ms),
            ],
        )?;
        Ok(())
    }

    pub fn counts(&self) -> Value {
        let count = |table: &str| -> i64 {
            let sql = format!("SELECT COUNT(*) FROM {table}");
            self.query_params(&sql, &[])
                .ok()
                .and_then(|rows| rows.into_iter().next())
                .and_then(|r| r.into_iter().next())
                .map(|p| p.as_i64())
                .unwrap_or(0)
        };
        json!({
            "episodes": count("episodes"),
            "decisionSteps": count("decision_steps"),
            "flywheelCycles": count("flywheel_cycles"),
            "eventReceipts": count("event_receipts"),
            "sessionRoutes": count("session_routes"),
        })
    }

    fn row_to_session_route(row: &[SqlParam]) -> Option<SessionRouteRecord> {
        if row.len() < 14 {
            return None;
        }
        let opt_text = |p: &SqlParam| match p {
            SqlParam::Null => None,
            SqlParam::Text(s) if s.is_empty() => None,
            SqlParam::Text(s) => Some(s.clone()),
            _ => None,
        };
        let expires_at_ms = match &row[13] {
            SqlParam::Null => None,
            SqlParam::Int(v) => Some(*v),
            _ => None,
        };
        Some(SessionRouteRecord {
            session_id: row[0].as_str().to_string(),
            app_bundle_id: row[1].as_str().to_string(),
            app_display_name: row[2].as_str().to_string(),
            session_title: row[3].as_str().to_string(),
            search_query: opt_text(&row[4]),
            project: opt_text(&row[5]),
            conversation_id: opt_text(&row[6]),
            sidebar_element_id: opt_text(&row[7]),
            match_mode: row[8].as_str().to_string(),
            created_at_ms: row[9].as_i64(),
            updated_at_ms: row[10].as_i64(),
            one_shot: row[11].as_i64() != 0,
            ttl_sec: row[12].as_i64().max(0) as u64,
            expires_at_ms,
        })
    }

    pub fn upsert_session_route(&self, rec: &SessionRouteRecord) -> Result<(), String> {
        let opt_param = |v: &Option<String>| match v {
            Some(s) if !s.trim().is_empty() => SqlParam::Text(s.clone()),
            _ => SqlParam::Null,
        };
        let expires_param = match rec.expires_at_ms {
            Some(v) => SqlParam::Int(v),
            None => SqlParam::Null,
        };
        self.execute_params(
            "INSERT INTO session_routes (
                session_id, app_bundle_id, app_display_name, session_title,
                search_query, project, conversation_id, sidebar_element_id,
                match_mode, created_at_ms, updated_at_ms,
                one_shot, ttl_sec, expires_at_ms
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)
             ON CONFLICT(session_id) DO UPDATE SET
                app_bundle_id = excluded.app_bundle_id,
                app_display_name = excluded.app_display_name,
                session_title = excluded.session_title,
                search_query = excluded.search_query,
                project = excluded.project,
                conversation_id = excluded.conversation_id,
                sidebar_element_id = excluded.sidebar_element_id,
                match_mode = excluded.match_mode,
                updated_at_ms = excluded.updated_at_ms,
                one_shot = excluded.one_shot,
                ttl_sec = excluded.ttl_sec,
                expires_at_ms = excluded.expires_at_ms",
            &[
                SqlParam::Text(rec.session_id.clone()),
                SqlParam::Text(rec.app_bundle_id.clone()),
                SqlParam::Text(rec.app_display_name.clone()),
                SqlParam::Text(rec.session_title.clone()),
                opt_param(&rec.search_query),
                opt_param(&rec.project),
                opt_param(&rec.conversation_id),
                opt_param(&rec.sidebar_element_id),
                SqlParam::Text(rec.match_mode.clone()),
                SqlParam::Int(rec.created_at_ms),
                SqlParam::Int(rec.updated_at_ms),
                SqlParam::Int(if rec.one_shot { 1 } else { 0 }),
                SqlParam::Int(rec.ttl_sec.min(i64::MAX as u64) as i64),
                expires_param,
            ],
        )
        .map(|_| ())
    }

    pub fn get_session_route(&self, session_id: &str) -> Result<Option<SessionRouteRecord>, String> {
        let rows = self.query_params(
            "SELECT session_id, app_bundle_id, app_display_name, session_title,
                    search_query, project, conversation_id, sidebar_element_id,
                    match_mode, created_at_ms, updated_at_ms,
                    one_shot, ttl_sec, expires_at_ms
             FROM session_routes WHERE session_id = ?1 LIMIT 1",
            &[SqlParam::Text(session_id.to_string())],
        )?;
        Ok(rows.first().and_then(|r| Self::row_to_session_route(r)))
    }

    pub fn list_session_routes(
        &self,
        app_bundle_id: Option<&str>,
    ) -> Result<Vec<SessionRouteRecord>, String> {
        let rows = match app_bundle_id.map(str::trim).filter(|s| !s.is_empty()) {
            Some(bid) => self.query_params(
                "SELECT session_id, app_bundle_id, app_display_name, session_title,
                        search_query, project, conversation_id, sidebar_element_id,
                        match_mode, created_at_ms, updated_at_ms,
                        one_shot, ttl_sec, expires_at_ms
                 FROM session_routes
                 WHERE app_bundle_id = ?1
                 ORDER BY updated_at_ms DESC",
                &[SqlParam::Text(bid.to_string())],
            )?,
            None => self.query_params(
                "SELECT session_id, app_bundle_id, app_display_name, session_title,
                        search_query, project, conversation_id, sidebar_element_id,
                        match_mode, created_at_ms, updated_at_ms,
                        one_shot, ttl_sec, expires_at_ms
                 FROM session_routes
                 ORDER BY updated_at_ms DESC",
                &[],
            )?,
        };
        Ok(rows
            .iter()
            .filter_map(|r| Self::row_to_session_route(r))
            .collect())
    }

    pub fn delete_session_route(&self, session_id: &str) -> Result<bool, String> {
        let existing = self.get_session_route(session_id)?.is_some();
        if !existing {
            return Ok(false);
        }
        self.execute_params(
            "DELETE FROM session_routes WHERE session_id = ?1",
            &[SqlParam::Text(session_id.to_string())],
        )?;
        Ok(true)
    }

    pub fn prune_expired_session_routes(&self, now_ms: i64) -> Result<usize, String> {
        self.execute_params(
            "DELETE FROM session_routes WHERE expires_at_ms IS NOT NULL AND expires_at_ms <= ?1",
            &[SqlParam::Int(now_ms)],
        )?;
        let n = unsafe { sqlite3_changes(self.raw) };
        Ok(n.max(0) as usize)
    }
}

/// Filters an event payload down to allowlisted non-text scalar/short metadata fields.
pub fn sanitize_receipt_meta(payload: &Value) -> Value {
    let mut out = Map::new();
    if let Some(obj) = payload.as_object() {
        for &key in RECEIPT_META_ALLOWLIST {
            if let Some(v) = obj.get(key) {
                match v {
                    Value::Null | Value::Bool(_) | Value::Number(_) => {
                        out.insert(key.to_string(), v.clone());
                    }
                    Value::String(s) if s.len() <= 128 => {
                        out.insert(key.to_string(), v.clone());
                    }
                    Value::String(s) => {
                        out.insert(
                            format!("{key}Hash"),
                            Value::String(short_id_hex(s.as_bytes())),
                        );
                    }
                    _ => {}
                }
            }
        }
        if let Some(opts) = obj.get("options").and_then(|v| v.as_array()) {
            out.entry("optionCount".to_string())
                .or_insert_with(|| Value::from(opts.len()));
        }
    }
    Value::Object(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_receipt_strips_passive_text() {
        let raw = json!({
            "state": "needs_choice",
            "prevState": "generating",
            "replyText": "SUPER_SECRET_PRIVATE_CHAT_BODY",
            "question": "Which option?",
            "text": "DO_NOT_PERSIST_ME",
            "options": [{"optionId": "1", "label": "PRIVATE_LABEL"}],
            "source": "ax",
            "windowId": 42
        });
        let meta = sanitize_receipt_meta(&raw);
        let serialized = meta.to_string();
        assert!(!serialized.contains("SUPER_SECRET_PRIVATE_CHAT_BODY"));
        assert!(!serialized.contains("DO_NOT_PERSIST_ME"));
        assert!(!serialized.contains("PRIVATE_LABEL"));
        assert!(!serialized.contains("Which option?"));
        assert_eq!(meta["state"], "needs_choice");
        assert_eq!(meta["prevState"], "generating");
        assert_eq!(meta["optionCount"], 1);
        assert_eq!(meta["windowId"], 42);
    }

    #[test]
    fn store_roundtrip_wal_and_no_passive_text() {
        let tmp = std::env::temp_dir().join(format!(
            "nn_daemon_store_test_{}.sqlite3",
            std::process::id()
        ));
        let _ = fs::remove_file(&tmp);
        let store = DaemonStore::open(&tmp).expect("open store");
        store
            .record_episode(&EpisodeRecord {
                run_id: "ep_1".into(),
                domain: "cua".into(),
                source_family: "test".into(),
                split_bucket: "runtime".into(),
                goal_kind: "ai.ask_turn".into(),
                goal_hash: "abc".into(),
                status: "completed".into(),
                stop_reason: "ok".into(),
                bound_model_digest: "deadbeef".into(),
                step_count: 1,
                timestamp_ms: 1000,
            })
            .expect("record episode");
        store
            .record_event_receipt(
                1,
                "cua",
                "cua.ai.needs_choice",
                Some("com.work.pc.doubao"),
                7,
                &json!({
                    "state": "needs_choice",
                    "replyText": "PRIVATE_TEXT_MUST_NOT_APPEAR_IN_DB",
                    "options": [{"optionId": "a", "label": "secret"}]
                }),
                1001,
            )
            .expect("record receipt");

        let counts = store.counts();
        assert_eq!(counts["episodes"], 1);
        assert_eq!(counts["eventReceipts"], 1);

        let rows = store
            .query_params("SELECT meta_json FROM event_receipts WHERE seq = 1", &[])
            .expect("query receipt");
        let meta_json = rows[0][0].as_str();
        assert!(!meta_json.contains("PRIVATE_TEXT_MUST_NOT_APPEAR_IN_DB"));
        assert!(!meta_json.contains("secret"));
        drop(store);
        for suffix in ["", "-wal", "-shm"] {
            let _ = fs::remove_file(format!("{}{}", tmp.display(), suffix));
        }
    }

    #[test]
    fn session_routes_crud_persists_across_reopen() {
        let tmp = std::env::temp_dir().join(format!(
            "nn_daemon_routes_test_{}.sqlite3",
            std::process::id()
        ));
        let _ = fs::remove_file(&tmp);
        let route = SessionRouteRecord {
            session_id: "sess_gemini_1".into(),
            app_bundle_id: "com.google.GeminiMacOS".into(),
            app_display_name: "Gemini".into(),
            session_title: "RouteCodex V3 架构治理".into(),
            search_query: Some("RouteCodex V3".into()),
            project: None,
            conversation_id: None,
            sidebar_element_id: Some("sidebar.conversation.c_abc123".into()),
            match_mode: "contains".into(),
            created_at_ms: 1000,
            updated_at_ms: 1000,
            one_shot: true,
            ttl_sec: 3600,
            expires_at_ms: Some(1000 + 3_600_000),
        };
        {
            let store = DaemonStore::open(&tmp).expect("open store");
            store.upsert_session_route(&route).expect("upsert route");
            assert_eq!(store.counts()["sessionRoutes"], 1);
            let fetched = store.get_session_route("sess_gemini_1").unwrap().unwrap();
            assert_eq!(fetched, route);
        }
        {
            let store = DaemonStore::open(&tmp).expect("reopen store");
            let list = store
                .list_session_routes(Some("com.google.GeminiMacOS"))
                .expect("list routes");
            assert_eq!(list.len(), 1);
            assert_eq!(list[0].sidebar_element_id.as_deref(), Some("sidebar.conversation.c_abc123"));
            assert!(list[0].one_shot);
            assert_eq!(list[0].ttl_sec, 3600);
            assert!(store.list_session_routes(Some("com.work.pc.doubao")).unwrap().is_empty());

            let mut updated = route.clone();
            updated.session_title = "Updated Title".into();
            updated.updated_at_ms = 2000;
            store.upsert_session_route(&updated).expect("update route");
            let got = store.get_session_route("sess_gemini_1").unwrap().unwrap();
            assert_eq!(got.session_title, "Updated Title");
            assert_eq!(got.created_at_ms, 1000);
            assert_eq!(got.updated_at_ms, 2000);

            assert!(store.delete_session_route("sess_gemini_1").unwrap());
            assert!(!store.delete_session_route("sess_gemini_1").unwrap());
            assert!(store.get_session_route("sess_gemini_1").unwrap().is_none());
        }
        for suffix in ["", "-wal", "-shm"] {
            let _ = fs::remove_file(format!("{}{}", tmp.display(), suffix));
        }
    }

    #[test]
    fn session_routes_ttl_expiration_and_legacy_migration() {
        let tmp = std::env::temp_dir().join(format!(
            "nn_daemon_routes_mig_{}.sqlite3",
            std::process::id()
        ));
        for suffix in ["", "-wal", "-shm"] {
            let _ = fs::remove_file(format!("{}{}", tmp.display(), suffix));
        }
        // Seed legacy 11-column session_routes table without one_shot/ttl_sec/expires_at_ms.
        {
            let c_path = CString::new(tmp.to_string_lossy().as_bytes()).unwrap();
            let mut raw: *mut sqlite3 = ptr::null_mut();
            let rc = unsafe {
                sqlite3_open_v2(
                    c_path.as_ptr(),
                    &mut raw,
                    SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_FULLMUTEX,
                    ptr::null(),
                )
            };
            assert_eq!(rc, SQLITE_OK);
            let legacy = DaemonStore { raw };
            legacy
                .exec(
                    "CREATE TABLE session_routes (
                        session_id TEXT PRIMARY KEY,
                        app_bundle_id TEXT NOT NULL,
                        app_display_name TEXT NOT NULL,
                        session_title TEXT NOT NULL,
                        search_query TEXT,
                        project TEXT,
                        conversation_id TEXT,
                        sidebar_element_id TEXT,
                        match_mode TEXT NOT NULL DEFAULT 'contains',
                        created_at_ms INTEGER NOT NULL,
                        updated_at_ms INTEGER NOT NULL
                    );
                    INSERT INTO session_routes VALUES (
                        'legacy_1', 'com.work.pc.doubao', '豆包工作', 'Legacy Title',
                        'Legacy Title', NULL, NULL, NULL, 'contains', 500, 500
                    );",
                )
                .unwrap();
        }

        // Reopen with current DaemonStore -> migrates cleanly and preserves legacy row.
        let store = DaemonStore::open(&tmp).expect("migrate legacy store");
        let legacy_row = store.get_session_route("legacy_1").unwrap().unwrap();
        assert!(!legacy_row.one_shot);
        assert_eq!(legacy_row.ttl_sec, 86_400);
        assert_eq!(legacy_row.expires_at_ms, None);
        assert!(!legacy_row.is_expired(9_999_999));

        // Add expired and active routes, then prune.
        let mut expired = legacy_row.clone();
        expired.session_id = "exp_1".into();
        expired.ttl_sec = 1;
        expired.expires_at_ms = Some(1000);
        store.upsert_session_route(&expired).unwrap();
        assert!(expired.is_expired(1000));
        assert!(expired.is_expired(1500));
        assert!(!expired.is_expired(999));

        let mut active = legacy_row.clone();
        active.session_id = "act_1".into();
        active.ttl_sec = 60;
        active.expires_at_ms = Some(5000);
        store.upsert_session_route(&active).unwrap();

        let pruned = store.prune_expired_session_routes(2000).unwrap();
        assert_eq!(pruned, 1);
        assert!(store.get_session_route("exp_1").unwrap().is_none());
        assert!(store.get_session_route("act_1").unwrap().is_some());
        assert!(store.get_session_route("legacy_1").unwrap().is_some());
        drop(store);
        for suffix in ["", "-wal", "-shm"] {
            let _ = fs::remove_file(format!("{}{}", tmp.display(), suffix));
        }
    }
}
