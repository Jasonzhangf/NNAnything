// Zero-dependency libsqlite3 WAL store for nn-browser single-table state.
// Keeps nn-browser storage isolated in ~/.nn-node/nn_browser_state.sqlite3.

use std::ffi::{CStr, CString};
use std::os::raw::{c_char, c_double, c_int, c_void};
use std::path::Path;
use std::ptr;

#[repr(C)]
pub struct sqlite3 {
    _private: [u8; 0],
}

#[repr(C)]
pub struct sqlite3_stmt {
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
    unsafe { std::mem::transmute::<isize, SqliteDestructor>(-1) }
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

    pub fn as_f64(&self) -> f64 {
        match self {
            SqlParam::Float(v) => *v,
            SqlParam::Int(v) => *v as f64,
            SqlParam::Text(s) => s.parse::<f64>().unwrap_or(0.0),
            SqlParam::Null => 0.0,
        }
    }

    pub fn as_str(&self) -> &str {
        match self {
            SqlParam::Text(s) => s.as_str(),
            _ => "",
        }
    }
}

pub struct BrowserDb {
    raw: *mut sqlite3,
}

impl Drop for BrowserDb {
    fn drop(&mut self) {
        if !self.raw.is_null() {
            unsafe {
                sqlite3_close_v2(self.raw);
            }
            self.raw = ptr::null_mut();
        }
    }
}

impl BrowserDb {
    pub fn open(path: &Path) -> Result<Self, String> {
        if let Some(parent) = path.parent() {
            if !parent.as_os_str().is_empty() {
                std::fs::create_dir_all(parent)
                    .map_err(|e| format!("failed to create db dir {}: {}", parent.display(), e))?;
            }
        }
        let db=Self::connect(path,SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE)?;
        db.exec_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA synchronous = NORMAL;
             PRAGMA foreign_keys = ON;
             PRAGMA temp_store = MEMORY;",
        )?;
        db.exec_batch(BROWSER_SINGLE_TABLE_DDL)?;
        db.exec_batch("BEGIN IMMEDIATE")?;
        if db.query_i64("SELECT count(*) FROM pragma_table_info('viewport_elements') WHERE name='reveal_hint'", &[])? == 0 {
            db.exec_batch("ALTER TABLE viewport_elements ADD COLUMN aria_expanded INTEGER;
                ALTER TABLE viewport_elements ADD COLUMN aria_controls TEXT NOT NULL DEFAULT '';
                ALTER TABLE viewport_elements ADD COLUMN reveal_hint INTEGER NOT NULL DEFAULT 0;
                ALTER TABLE decision_progress ADD COLUMN sub_progress_reason TEXT;")?;
        }
        if db.query_i64("SELECT count(*) FROM pragma_table_info('viewport_elements') WHERE name='scrollable_axes'", &[])? == 0 {
            db.exec_batch("ALTER TABLE viewport_elements ADD COLUMN scrollable_axes TEXT NOT NULL DEFAULT 'none';")?;
        }
        let frame_columns = db.query("PRAGMA table_info(viewport_frames)", &[])?;
        for (name, ty) in [
            ("stack_depth", "INTEGER NOT NULL DEFAULT 1"),
            ("surface_layer_kind", "TEXT NOT NULL DEFAULT 'root_page'"),
            ("anchor_scroll_y", "REAL NOT NULL DEFAULT 0.0"),
        ] {
            if !frame_columns.iter().any(|r| r[1].as_str() == name) {
                db.exec_batch(&format!("ALTER TABLE viewport_frames ADD COLUMN {name} {ty}"))?;
            }
        }
        let columns=db.query("PRAGMA table_info(episodes)",&[])?;
        for (name,ty) in [
            ("caller_app","TEXT NOT NULL DEFAULT 'unknown'"),
            ("caller_task_id","TEXT"),
            ("binary_version","TEXT NOT NULL DEFAULT 'unknown'"),
            ("model_source","TEXT NOT NULL DEFAULT 'unknown'"),
            ("error_code","TEXT"),
            ("driver_source","TEXT NOT NULL DEFAULT 'unknown'"),
            ("parent_run_id","TEXT NOT NULL DEFAULT ''"),
            ("profile_tier","TEXT NOT NULL DEFAULT 'Tier0_Ephemeral'"),
            ("resumed_from_token","TEXT NOT NULL DEFAULT ''"),
            ("layout_family_hash","TEXT NOT NULL DEFAULT ''"),
        ] {
            if !columns.iter().any(|r|r[1].as_str()==name) {
                db.exec_batch(&format!("ALTER TABLE episodes ADD COLUMN {name} {ty}"))?;
            }
        }
        let step_columns = db.query("PRAGMA table_info(decision_steps)", &[])?;
        if !step_columns.iter().any(|r| r[1].as_str() == "layout_family_hash") {
            db.exec_batch("ALTER TABLE decision_steps ADD COLUMN layout_family_hash TEXT NOT NULL DEFAULT ''")?;
        }
        db.exec_batch("COMMIT")?;
        Ok(db)
    }

    pub fn read_only(path:&Path)->Result<Self,String>{
        const SQLITE_OPEN_READONLY:c_int=1;
        Self::connect(path,SQLITE_OPEN_READONLY)
    }

    pub fn query_only(path: &Path) -> Result<Self,String> {
        // A restored WAL database can need its -shm sidecar initialized on macOS.
        // Never create the source database or run schema/bootstrap code here.
        let db=Self::connect(path,SQLITE_OPEN_READWRITE)?;
        db.exec_batch("PRAGMA query_only=ON;")?;
        Ok(db)
    }

    fn connect(path: &Path, flags: i32) -> Result<Self,String> {
        let path_str = path
            .to_str()
            .ok_or_else(|| format!("non-utf8 sqlite path: {}", path.display()))?;
        let c_path = CString::new(path_str).map_err(|e| format!("invalid db path: {}", e))?;
        let mut raw: *mut sqlite3 = ptr::null_mut();
        let rc = unsafe {
            sqlite3_open_v2(
                c_path.as_ptr(),
                &mut raw,
                flags | SQLITE_OPEN_FULLMUTEX,
                ptr::null(),
            )
        };
        if rc != SQLITE_OK || raw.is_null() {
            let msg = if raw.is_null() {
                format!("sqlite3_open_v2 rc={}", rc)
            } else {
                let err = unsafe { CStr::from_ptr(sqlite3_errmsg(raw)) }
                    .to_string_lossy()
                    .into_owned();
                unsafe {
                    sqlite3_close_v2(raw);
                }
                err
            };
            return Err(format!("failed to open {}: {}", path.display(), msg));
        }
        unsafe {
            sqlite3_busy_timeout(raw, 5000);
        }
        Ok(Self { raw })
    }

    fn err_msg(&self) -> String {
        unsafe {
            let p = sqlite3_errmsg(self.raw);
            if p.is_null() {
                "unknown sqlite error".to_string()
            } else {
                CStr::from_ptr(p).to_string_lossy().into_owned()
            }
        }
    }

    pub fn exec_batch(&self, sql: &str) -> Result<(), String> {
        let c_sql = CString::new(sql).map_err(|e| format!("invalid sql batch: {}", e))?;
        let mut errmsg: *mut c_char = ptr::null_mut();
        let rc = unsafe { sqlite3_exec(self.raw, c_sql.as_ptr(), None, ptr::null_mut(), &mut errmsg) };
        if rc != SQLITE_OK {
            let msg = if !errmsg.is_null() {
                let s = unsafe { CStr::from_ptr(errmsg) }.to_string_lossy().into_owned();
                unsafe {
                    sqlite3_free(errmsg as *mut c_void);
                }
                s
            } else {
                self.err_msg()
            };
            return Err(format!("sqlite exec error (rc={}): {}", rc, msg));
        }
        Ok(())
    }

    pub fn execute(&self, sql: &str, params: &[SqlParam]) -> Result<i64, String> {
        let c_sql = CString::new(sql).map_err(|e| format!("invalid sql: {}", e))?;
        let mut stmt: *mut sqlite3_stmt = ptr::null_mut();
        let rc = unsafe {
            sqlite3_prepare_v2(self.raw, c_sql.as_ptr(), -1, &mut stmt, ptr::null_mut())
        };
        if rc != SQLITE_OK || stmt.is_null() {
            return Err(format!("sqlite prepare failed: {} | sql={}", self.err_msg(), sql));
        }
        if let Err(e) = self.bind_all(stmt, params) {
            unsafe {
                sqlite3_finalize(stmt);
            }
            return Err(e);
        }
        let step_rc = unsafe { sqlite3_step(stmt) };
        unsafe {
            sqlite3_finalize(stmt);
        }
        if step_rc != SQLITE_DONE && step_rc != SQLITE_ROW {
            return Err(format!(
                "sqlite step failed (rc={}): {} | sql={}",
                step_rc,
                self.err_msg(),
                sql
            ));
        }
        Ok(unsafe { sqlite3_last_insert_rowid(self.raw) })
    }

    /// Required evidence writes cannot use the previous insert's row id as proof.
    pub fn execute_one(&self, sql: &str, params: &[SqlParam]) -> Result<i64, String> {
        let row_id = self.execute(sql, params)?;
        let changed = unsafe { sqlite3_changes(self.raw) };
        if changed != 1 {
            return Err(format!("expected one evidence row, affected {} rows | sql={}", changed, sql));
        }
        Ok(row_id)
    }

    pub fn query(&self, sql: &str, params: &[SqlParam]) -> Result<Vec<Vec<SqlParam>>, String> {
        let c_sql = CString::new(sql).map_err(|e| format!("invalid sql: {}", e))?;
        let mut stmt: *mut sqlite3_stmt = ptr::null_mut();
        let rc = unsafe {
            sqlite3_prepare_v2(self.raw, c_sql.as_ptr(), -1, &mut stmt, ptr::null_mut())
        };
        if rc != SQLITE_OK || stmt.is_null() {
            return Err(format!("sqlite prepare failed: {} | sql={}", self.err_msg(), sql));
        }
        if let Err(e) = self.bind_all(stmt, params) {
            unsafe {
                sqlite3_finalize(stmt);
            }
            return Err(e);
        }
        let col_count = unsafe { sqlite3_column_count(stmt) };
        let mut rows = Vec::new();
        loop {
            let step_rc = unsafe { sqlite3_step(stmt) };
            if step_rc == SQLITE_ROW {
                let mut row = Vec::with_capacity(col_count as usize);
                for c in 0..col_count {
                    let ctype = unsafe { sqlite3_column_type(stmt, c) };
                    let val = match ctype {
                        SQLITE_INTEGER => SqlParam::Int(unsafe { sqlite3_column_int64(stmt, c) }),
                        SQLITE_FLOAT => SqlParam::Float(unsafe { sqlite3_column_double(stmt, c) }),
                        SQLITE_TEXT => {
                            let ptr_u8 = unsafe { sqlite3_column_text(stmt, c) };
                            let len = unsafe { sqlite3_column_bytes(stmt, c) };
                            if ptr_u8.is_null() || len <= 0 {
                                SqlParam::Text(String::new())
                            } else {
                                let slice =
                                    unsafe { std::slice::from_raw_parts(ptr_u8, len as usize) };
                                SqlParam::Text(String::from_utf8_lossy(slice).into_owned())
                            }
                        }
                        SQLITE_NULL => SqlParam::Null,
                        _ => {
                            let ptr_u8 = unsafe { sqlite3_column_text(stmt, c) };
                            let len = unsafe { sqlite3_column_bytes(stmt, c) };
                            if ptr_u8.is_null() || len <= 0 {
                                SqlParam::Null
                            } else {
                                let slice =
                                    unsafe { std::slice::from_raw_parts(ptr_u8, len as usize) };
                                SqlParam::Text(String::from_utf8_lossy(slice).into_owned())
                            }
                        }
                    };
                    row.push(val);
                }
                rows.push(row);
            } else if step_rc == SQLITE_DONE {
                break;
            } else {
                let msg = self.err_msg();
                unsafe {
                    sqlite3_finalize(stmt);
                }
                return Err(format!("sqlite query step failed (rc={}): {}", step_rc, msg));
            }
        }
        unsafe {
            sqlite3_finalize(stmt);
        }
        Ok(rows)
    }

    pub fn query_i64(&self, sql: &str, params: &[SqlParam]) -> Result<i64, String> {
        let rows = self.query(sql, params)?;
        Ok(rows
            .first()
            .and_then(|r| r.first())
            .map(|v| v.as_i64())
            .unwrap_or(0))
    }

    fn bind_all(&self, stmt: *mut sqlite3_stmt, params: &[SqlParam]) -> Result<(), String> {
        for (i, p) in params.iter().enumerate() {
            let idx = (i + 1) as c_int;
            let rc = match p {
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
            if rc != SQLITE_OK {
                return Err(format!(
                    "sqlite bind param #{} failed (rc={}): {}",
                    idx,
                    rc,
                    self.err_msg()
                ));
            }
        }
        Ok(())
    }
}

pub const BROWSER_SINGLE_TABLE_DDL: &str = "
CREATE TABLE IF NOT EXISTS episodes (
    run_id TEXT PRIMARY KEY,
    profile_id TEXT NOT NULL,
    profile_tier TEXT NOT NULL DEFAULT 'Tier0_Ephemeral',
    resumed_from_token TEXT NOT NULL DEFAULT '',
    source_family TEXT NOT NULL,
    layout_family_hash TEXT NOT NULL DEFAULT '',
    split_bucket TEXT NOT NULL DEFAULT 'train',
    goal_kind TEXT NOT NULL,
    goal_json TEXT NOT NULL,
    parent_run_id TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL,
    stop_reason TEXT NOT NULL DEFAULT '',
    bound_model_digest TEXT NOT NULL,
    max_steps INTEGER NOT NULL,
    step_count INTEGER NOT NULL DEFAULT 0,
    refusal_count INTEGER NOT NULL DEFAULT 0,
    consecutive_waits INTEGER NOT NULL DEFAULT 0,
    observation_complete INTEGER NOT NULL DEFAULT 1,
    created_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS observation_failures (
    run_id TEXT PRIMARY KEY REFERENCES episodes(run_id) ON DELETE CASCADE,
    phase TEXT NOT NULL,
    error_code TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS viewport_frames (
    frame_id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL,
    step_idx INTEGER NOT NULL,
    doc_epoch INTEGER NOT NULL,
    frame_rev INTEGER NOT NULL,
    vw REAL NOT NULL,
    vh REAL NOT NULL,
    scroll_x REAL NOT NULL,
    scroll_y REAL NOT NULL,
    max_scroll_y REAL NOT NULL,
    stack_depth INTEGER NOT NULL DEFAULT 1,
    surface_layer_kind TEXT NOT NULL DEFAULT 'root_page',
    anchor_scroll_y REAL NOT NULL DEFAULT 0.0,
    active_elem_key TEXT NOT NULL DEFAULT '',
    active_editable INTEGER NOT NULL DEFAULT 0,
    has_blocking_modal INTEGER NOT NULL DEFAULT 0,
    has_auth_barrier INTEGER NOT NULL DEFAULT 0,
    has_captcha_barrier INTEGER NOT NULL DEFAULT 0,
    has_payment_barrier INTEGER NOT NULL DEFAULT 0,
    visual_loading INTEGER NOT NULL DEFAULT 0,
    inflight_mutations INTEGER NOT NULL DEFAULT 0,
    unassessed_count INTEGER NOT NULL DEFAULT 0,
    unassessed_blocking_gap INTEGER NOT NULL DEFAULT 0,
    unassessed_json TEXT NOT NULL DEFAULT '[]',
    created_at_ms INTEGER NOT NULL,
    FOREIGN KEY(run_id) REFERENCES episodes(run_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_viewport_frames_run_step
    ON viewport_frames(run_id, step_idx);

CREATE TABLE IF NOT EXISTS recovery_witnesses (
    frame_id INTEGER PRIMARY KEY REFERENCES viewport_frames(frame_id) ON DELETE CASCADE,
    witness_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS navigation_witnesses (
    frame_id INTEGER PRIMARY KEY REFERENCES viewport_frames(frame_id) ON DELETE CASCADE,
    page_url TEXT NOT NULL,
    next_key TEXT NOT NULL,
    next_href TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS viewport_elements (
    elem_row_id INTEGER PRIMARY KEY AUTOINCREMENT,
    frame_id INTEGER NOT NULL,
    run_id TEXT NOT NULL,
    elem_key TEXT NOT NULL,
    container_elem_key TEXT NOT NULL DEFAULT '',
    container_match_state TEXT NOT NULL DEFAULT 'none',
    tag TEXT NOT NULL,
    role TEXT NOT NULL,
    input_type TEXT NOT NULL DEFAULT '',
    surface_kind TEXT NOT NULL,
    exposure_state TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    editable INTEGER NOT NULL DEFAULT 0,
    focused INTEGER NOT NULL DEFAULT 0,
    in_modal INTEGER NOT NULL DEFAULT 0,
    clipped_x REAL NOT NULL,
    clipped_y REAL NOT NULL,
    clipped_w REAL NOT NULL,
    clipped_h REAL NOT NULL,
    hit_x REAL NOT NULL,
    hit_y REAL NOT NULL,
    effective_opacity REAL NOT NULL,
    visible_label TEXT NOT NULL DEFAULT '',
    current_value TEXT NOT NULL DEFAULT '',
    target_slot_name TEXT NOT NULL DEFAULT '',
    aria_expanded INTEGER, aria_controls TEXT NOT NULL DEFAULT '', reveal_hint INTEGER NOT NULL DEFAULT 0,
    scrollable_axes TEXT NOT NULL DEFAULT 'none',
    goal_match_score REAL NOT NULL DEFAULT 0.0,
    item_key TEXT NOT NULL DEFAULT '',
    item_fields_json TEXT NOT NULL DEFAULT '{}',
    FOREIGN KEY(frame_id) REFERENCES viewport_frames(frame_id) ON DELETE CASCADE,
    FOREIGN KEY(run_id) REFERENCES episodes(run_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_viewport_elements_frame
    ON viewport_elements(frame_id);

CREATE TABLE IF NOT EXISTS goal_ledger (
    cond_row_id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL,
    cond_id TEXT NOT NULL,
    cond_kind TEXT NOT NULL,
    slot_name TEXT NOT NULL DEFAULT '',
    expected_value TEXT NOT NULL DEFAULT '',
    target_count INTEGER NOT NULL DEFAULT 1,
    current_count INTEGER NOT NULL DEFAULT 0,
    required INTEGER NOT NULL DEFAULT 1,
    status TEXT NOT NULL DEFAULT 'pending',
    evidence TEXT NOT NULL DEFAULT '',
    UNIQUE(run_id, cond_id),
    FOREIGN KEY(run_id) REFERENCES episodes(run_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS receipts (
    receipt_id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL,
    step_idx INTEGER NOT NULL,
    before_frame_id INTEGER NOT NULL,
    after_frame_id INTEGER NOT NULL,
    chosen_op TEXT NOT NULL,
    target_elem_key TEXT NOT NULL DEFAULT '',
    actuation_status TEXT NOT NULL,
    refusal_code TEXT NOT NULL DEFAULT '',
    focus_acquired INTEGER NOT NULL DEFAULT 0,
    echo_matched INTEGER NOT NULL DEFAULT 0,
    popup_delta INTEGER NOT NULL DEFAULT 0,
    scroll_delta REAL NOT NULL DEFAULT 0.0,
    dom_added_count INTEGER NOT NULL DEFAULT 0,
    extracted_delta INTEGER NOT NULL DEFAULT 0,
    no_effect INTEGER NOT NULL DEFAULT 0,
    latency_ms INTEGER NOT NULL DEFAULT 0,
    FOREIGN KEY(run_id) REFERENCES episodes(run_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_receipts_run_target
    ON receipts(run_id, target_elem_key);

CREATE TABLE IF NOT EXISTS decision_steps (
    decision_id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL,
    step_idx INTEGER NOT NULL,
    frame_id INTEGER NOT NULL,
    source_family TEXT NOT NULL,
    layout_family_hash TEXT NOT NULL DEFAULT '',
    split_bucket TEXT NOT NULL,
    is_anchor INTEGER NOT NULL DEFAULT 0,
    bound_model_digest TEXT NOT NULL,
    chosen_idx INTEGER NOT NULL,
    chosen_op TEXT NOT NULL,
    chosen_elem_key TEXT NOT NULL DEFAULT '',
    candidates_json TEXT NOT NULL,
    gold_idx INTEGER NOT NULL DEFAULT -1,
    label_status TEXT NOT NULL DEFAULT 'unlabeled',
    label_reason TEXT NOT NULL DEFAULT '',
    FOREIGN KEY(run_id) REFERENCES episodes(run_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_decision_steps_label
    ON decision_steps(label_status, split_bucket);

CREATE TABLE IF NOT EXISTS decision_progress (
    decision_id INTEGER PRIMARY KEY REFERENCES decision_steps(decision_id) ON DELETE CASCADE,
    receipt_id INTEGER NOT NULL UNIQUE REFERENCES receipts(receipt_id) ON DELETE CASCADE,
    progressed INTEGER NOT NULL CHECK(progressed IN (0,1)),
    sub_progress_reason TEXT
);

CREATE TABLE IF NOT EXISTS extracted_items (
    item_row_id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL,
    step_idx INTEGER NOT NULL,
    item_key TEXT NOT NULL,
    fields_json TEXT NOT NULL,
    UNIQUE(run_id, item_key),
    FOREIGN KEY(run_id) REFERENCES episodes(run_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS flywheel_cycles (
    cycle_id TEXT PRIMARY KEY,
    started_at_ms INTEGER NOT NULL,
    finished_at_ms INTEGER NOT NULL,
    prior_model_digest TEXT NOT NULL,
    candidate_model_digest TEXT NOT NULL,
    train_groups INTEGER NOT NULL,
    dev_groups INTEGER NOT NULL,
    verification_groups INTEGER NOT NULL,
    collision_count INTEGER NOT NULL,
    prior_anchor_acc REAL NOT NULL,
    cand_anchor_acc REAL NOT NULL,
    prior_verif_acc REAL NOT NULL,
    cand_verif_acc REAL NOT NULL,
    reload_parity_ok INTEGER NOT NULL,
    cas_ok INTEGER NOT NULL,
    outcome TEXT NOT NULL,
    reason TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS cycle_members (
    cycle_id TEXT NOT NULL REFERENCES flywheel_cycles(cycle_id) ON DELETE CASCADE,
    decision_id INTEGER NOT NULL,
    split_bucket TEXT NOT NULL,
    is_anchor INTEGER NOT NULL,
    legal_count INTEGER NOT NULL,
    gold_idx INTEGER NOT NULL,
    PRIMARY KEY(cycle_id,decision_id)
);

CREATE TABLE IF NOT EXISTS conflict_records (
    conflict_id INTEGER PRIMARY KEY AUTOINCREMENT,
    cycle_id TEXT NOT NULL,
    feature_hash TEXT NOT NULL,
    decision_id_a INTEGER NOT NULL,
    decision_id_b INTEGER NOT NULL,
    op_a TEXT NOT NULL,
    op_b TEXT NOT NULL,
    detail TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS origin_pacing_ledger (
    profile_id TEXT NOT NULL,
    origin TEXT NOT NULL,
    window_1m_start_ms INTEGER NOT NULL DEFAULT 0,
    window_1m_actions INTEGER NOT NULL DEFAULT 0,
    window_15m_start_ms INTEGER NOT NULL DEFAULT 0,
    window_15m_actions INTEGER NOT NULL DEFAULT 0,
    window_1h_start_ms INTEGER NOT NULL DEFAULT 0,
    window_1h_navs INTEGER NOT NULL DEFAULT 0,
    soft_risk_score INTEGER NOT NULL DEFAULT 0,
    cooldown_until_ms INTEGER NOT NULL DEFAULT 0,
    updated_at_ms INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(profile_id, origin)
);

CREATE TABLE IF NOT EXISTS resume_checkpoints (
    resume_token TEXT PRIMARY KEY,
    parent_run_id TEXT NOT NULL,
    profile_id TEXT NOT NULL,
    profile_tier TEXT NOT NULL,
    checkpoint_url TEXT NOT NULL,
    anchor_scroll_y REAL NOT NULL DEFAULT 0.0,
    stack_depth INTEGER NOT NULL DEFAULT 1,
    pause_reason TEXT NOT NULL,
    satisfied_cond_ids_json TEXT NOT NULL DEFAULT '[]',
    goal_json TEXT NOT NULL,
    consumed INTEGER NOT NULL DEFAULT 0,
    created_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS feed_cruise_drills (
    drill_row_id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL,
    drill_seq INTEGER NOT NULL,
    card_key TEXT NOT NULL,
    layer_kind TEXT NOT NULL,
    entry_anchor_scroll_y REAL NOT NULL DEFAULT 0.0,
    exit_scroll_y REAL NOT NULL DEFAULT 0.0,
    anchor_restored INTEGER NOT NULL DEFAULT 0,
    slide_count INTEGER NOT NULL DEFAULT 0,
    comment_count INTEGER NOT NULL DEFAULT 0,
    detail_keys_json TEXT NOT NULL DEFAULT '[]',
    created_at_ms INTEGER NOT NULL,
    FOREIGN KEY(run_id) REFERENCES episodes(run_id) ON DELETE CASCADE
);
";
