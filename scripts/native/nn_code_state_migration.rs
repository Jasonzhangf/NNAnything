// Idempotent incremental migration of `~/.nn-node/nn_code_state.sqlite3` toward the
// unified four-table schema (episodes / decision_steps / flywheel_cycles / conflict_records).
//
// Every step is additive and re-runnable: columns are added only when absent, legacy
// rows keep NULL (never a fabricated value), and no existing column is renamed,
// retyped or dropped. The migration is invoked on every database open, so a
// second run must report `already_applied` and write nothing.

use crate::sqlite::{Db, SQLITE_ROW};

const MIGRATION_VERSION: i64 = 2;

/// One additive column that the unified schema requires.
pub struct ColumnSpec {
    pub table: &'static str,
    pub column: &'static str,
    /// Column definition appended after the name; must stay nullable so legacy
    /// rows are distinguishable from explicit false / 0.
    pub ddl: &'static str,
}

// @table:decisions object=UnifiedSchemaColumn module=nn-code-state-migration
pub const UNIFIED_COLUMNS: &[ColumnSpec] = &[
    ColumnSpec { table: "episodes", column: "caller_app", ddl: "TEXT NOT NULL DEFAULT 'unknown'" },
    ColumnSpec { table: "episodes", column: "caller_task_id", ddl: "TEXT" },
    ColumnSpec { table: "episodes", column: "binary_version", ddl: "TEXT NOT NULL DEFAULT 'unknown'" },
    ColumnSpec { table: "episodes", column: "model_source", ddl: "TEXT NOT NULL DEFAULT 'unknown'" },
    ColumnSpec { table: "episodes", column: "error_code", ddl: "TEXT" },
    ColumnSpec {
        table: "decision_steps",
        column: "candidates_json",
        ddl: "TEXT",
    },
    ColumnSpec {
        table: "decision_steps",
        column: "label_status",
        ddl: "TEXT CHECK(label_status IN ('unlabeled','labeled','incomplete'))",
    },
    ColumnSpec {
        table: "decision_steps",
        column: "candidate_costs_json",
        ddl: "TEXT",
    },
    ColumnSpec {
        table: "decision_steps",
        column: "evidence_anchor_sha",
        ddl: "TEXT",
    },
    ColumnSpec {
        table: "flywheel_cycles",
        column: "missing_evidence_json",
        ddl: "TEXT",
    },
];

/// Tables whose presence proves the unified schema step ran.
pub const UNIFIED_TABLES: &[&str] = &[
    "episodes",
    "decision_steps",
    "flywheel_cycles",
    "conflict_records",
];

/// Conflict records are the only unified table nn-code does not create yet; its
/// domain consumers may still write rows later, so the store must exist.
pub const CONFLICT_RECORDS_DDL: &str = "
CREATE TABLE IF NOT EXISTS conflict_records (
  conflict_id       INTEGER PRIMARY KEY AUTOINCREMENT,
  cycle_id          INTEGER,
  run_id            TEXT,
  step_idx          INTEGER,
  prior_choice      TEXT,
  candidate_choice  TEXT,
  gold_ref          TEXT,
  reason            TEXT NOT NULL,
  disposition       TEXT,
  created_at_ms     INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_conflict_records_cycle ON conflict_records(cycle_id, created_at_ms);
";

#[derive(Debug)]
pub struct MigrationReport {
    pub applied: bool,
    pub added_columns: Vec<String>,
    pub created_tables: Vec<String>,
    pub missing_tables: Vec<String>,
    pub version: i64,
}

impl MigrationReport {
    pub fn to_json(&self) -> String {
        let cols = self
            .added_columns
            .iter()
            .map(|c| crate::json::escape_json_str(c))
            .collect::<Vec<_>>()
            .join(",");
        let tables = self
            .created_tables
            .iter()
            .map(|c| crate::json::escape_json_str(c))
            .collect::<Vec<_>>()
            .join(",");
        let missing = self
            .missing_tables
            .iter()
            .map(|c| crate::json::escape_json_str(c))
            .collect::<Vec<_>>()
            .join(",");
        format!(
            "{{\"schema\":\"nnanything.nn-code.state-migration.v1\",\"version\":{},\"status\":{},\"addedColumns\":[{}],\"createdTables\":[{}],\"missingTables\":[{}]}}",
            self.version,
            crate::json::escape_json_str(if self.applied { "applied" } else { "already_applied" }),
            cols,
            tables,
            missing,
        )
    }
}

fn table_exists(db: &Db, table: &str) -> Result<bool, String> {
    let st = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1")?;
    st.bind_text(1, table)?;
    Ok(st.step()? == SQLITE_ROW)
}

fn column_exists(db: &Db, table: &str, column: &str) -> Result<bool, String> {
    let st = db.prepare(&format!(
        "SELECT 1 FROM pragma_table_info('{table}') WHERE name=?1"
    ))?;
    st.bind_text(1, column)?;
    Ok(st.step()? == SQLITE_ROW)
}

/// Additive, re-runnable migration. Must be called inside the caller's writer
/// transaction so concurrent opens serialize on one schema change.
pub fn apply(db: &Db) -> Result<MigrationReport, String> {
    let mut report = MigrationReport {
        applied: false,
        added_columns: Vec::new(),
        created_tables: Vec::new(),
        missing_tables: Vec::new(),
        version: MIGRATION_VERSION,
    };
    if !table_exists(db, "conflict_records")? {
        db.exec(CONFLICT_RECORDS_DDL)?;
        report.created_tables.push("conflict_records".to_string());
        report.applied = true;
    }
    for spec in UNIFIED_COLUMNS {
        if !table_exists(db, spec.table)? {
            report.missing_tables.push(format!("{}", spec.table));
            return Err(format!(
                "STATE_MIGRATION_TABLE_MISSING: {} (base single-table DDL did not run)",
                spec.table
            ));
        }
        if column_exists(db, spec.table, spec.column)? {
            continue;
        }
        db.exec(&format!(
            "ALTER TABLE {} ADD COLUMN {} {}",
            spec.table, spec.column, spec.ddl
        ))
        .map_err(|e| format!("STATE_MIGRATION_ALTER_FAILED {}: {e}", spec.column))?;
        report
            .added_columns
            .push(format!("{}.{}", spec.table, spec.column));
        report.applied = true;
    }
    for table in UNIFIED_TABLES {
        if !table_exists(db, table)? && !report.missing_tables.iter().any(|m| m == table) {
            report.missing_tables.push((*table).to_string());
        }
    }
    Ok(report)
}

/// Public entry used by the CLI when it opens the shared database.
pub fn migrate_nn_code_state(db: &Db) -> Result<MigrationReport, String> {
    db.with_tx(|| apply(db))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::PathBuf;

    fn temp_db(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "nn-code-migration-{tag}-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir.join("state.sqlite3")
    }

    fn legacy_db(path: &PathBuf) {
        // Pre-migration layout: the unified columns are absent.
        let db = Db::open_unified(path).unwrap();
        db.exec(
            "DROP TABLE IF EXISTS conflict_records;
             DROP INDEX IF EXISTS idx_conflict_records_cycle;
             DROP INDEX IF EXISTS idx_decision_steps_flywheel;
             DROP TABLE decision_steps;",
        )
        .unwrap();
        db.exec(
            "CREATE TABLE decision_steps (
               run_id TEXT NOT NULL,
               step_idx INTEGER NOT NULL,
               cand_idx INTEGER NOT NULL,
               candidate_ref TEXT NOT NULL,
               op TEXT NOT NULL,
               target_arg TEXT NOT NULL,
               features_blob BLOB NOT NULL,
               model_score REAL NOT NULL,
               is_selected INTEGER NOT NULL CHECK (is_selected IN (0,1)),
               gate_refused TEXT,
               receipt_id TEXT,
               oracle_allowed INTEGER,
               oracle_source TEXT,
               partition_bucket TEXT,
               PRIMARY KEY (run_id, step_idx, cand_idx)
             );
             INSERT INTO episodes (run_id, repo_id, repo_root, query_kind, target_symbol,
               language_filter, authorized_scopes, result_mode, max_depth, max_steps,
               steps_executed, model_id, model_blake3, status, flywheel_queued,
               started_at_ms, duration_ms)
             VALUES ('legacy-run','repo','/tmp/repo','symbols','seed','ts','[\".\"]','one',
               2,64,1,'m','b','achieved',0,1,2);
             INSERT INTO decision_steps (run_id, step_idx, cand_idx, candidate_ref, op,
               target_arg, features_blob, model_score, is_selected, oracle_allowed)
             VALUES ('legacy-run',0,0,'c0','RG_EXACT','{}',x'00',0.5,1,1);",
        )
        .unwrap();
    }

    fn columns(path: &PathBuf, table: &str) -> Vec<String> {
        let db = Db::open_unified(path).unwrap();
        let st = db
            .prepare(&format!("SELECT name FROM pragma_table_info('{table}')"))
            .unwrap();
        let mut out = Vec::new();
        while st.step().unwrap() == SQLITE_ROW {
            out.push(st.col_text(0));
        }
        out
    }

    #[test]
    fn migration_adds_unified_columns_and_is_idempotent() {
        let path = temp_db("idempotent");
        legacy_db(&path);
        {
            let db = Db::open_unified(&path).unwrap();
            let first = migrate_nn_code_state(&db).unwrap();
            assert!(first.applied, "first run must change schema");
            assert_eq!(first.missing_tables, Vec::<String>::new());
            let cols = columns(&path, "decision_steps");
            for spec in UNIFIED_COLUMNS.iter().filter(|s| s.table == "decision_steps") {
                assert!(cols.iter().any(|c| c == spec.column), "missing {}", spec.column);
            }
            let cycle_cols = columns(&path, "flywheel_cycles");
            for spec in UNIFIED_COLUMNS.iter().filter(|s| s.table == "flywheel_cycles") {
                assert!(cycle_cols.iter().any(|c| c == spec.column), "missing {}", spec.column);
            }
            let second = migrate_nn_code_state(&db).unwrap();
            assert!(!second.applied, "second run must not change schema");
            assert!(second.added_columns.is_empty());
            assert!(second.created_tables.is_empty());
            // Legacy row keeps NULL, never a fabricated value.
            let st = db
                .prepare("SELECT candidates_json, label_status, candidate_costs_json, evidence_anchor_sha FROM decision_steps WHERE run_id='legacy-run'")
                .unwrap();
            assert_eq!(st.step().unwrap(), SQLITE_ROW);
            for i in 0..4 {
                assert!(st.col_is_null(i), "column {i} must stay NULL for legacy rows");
            }
        }
        let _ = fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn migration_creates_conflict_records_once() {
        let path = temp_db("conflict");
        legacy_db(&path);
        let db = Db::open_unified(&path).unwrap();
        let first = migrate_nn_code_state(&db).unwrap();
        assert!(first.created_tables.iter().any(|t| t == "conflict_records"));
        let second = migrate_nn_code_state(&db).unwrap();
        assert!(!second.applied);
        let st = db
            .prepare("SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='conflict_records'")
            .unwrap();
        assert_eq!(st.step().unwrap(), SQLITE_ROW);
        assert_eq!(st.col_i64(0), 1);
        drop(st);
        drop(db);
        let _ = fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn migration_reports_missing_base_table_without_partial_writes() {
        let path = temp_db("missing");
        {
            let db = Db::open_unified(&path).unwrap();
            db.exec("DROP TABLE decision_steps;").unwrap();
            let err = migrate_nn_code_state(&db).unwrap_err();
            assert!(err.contains("STATE_MIGRATION_TABLE_MISSING"), "{err}");
        }
        let _ = fs::remove_dir_all(path.parent().unwrap());
    }
}
