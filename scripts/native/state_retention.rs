// Declarative table-driven DB hemostasis, persistence gating, bounded retention, and safe compaction.
// Zero handwritten discrete policy control flow: every persistence, pruning, and counter
// disposition is decided through `@table:decisions` and `appsdk_table_engine::decide`.

use crate::json::escape_json_str;
use crate::sqlite::{Db, SQLITE_ROW};
use std::time::{SystemTime, UNIX_EPOCH};

pub const DEFAULT_MAX_LABELED_STEPS: usize = 5_000;
pub const DEFAULT_MAX_UNLABELED_COMPACT: usize = 0;
pub const DEFAULT_MAX_UNLABELED_TICK: usize = 512;
pub const DEFAULT_RECEIPT_RETENTION_DAYS: u64 = 7;
pub const DEFAULT_MAX_RECEIPT_EPISODES: usize = 2_000;

pub const COUNTER_DETERMINISTIC_SINGLE: &str = "deterministic_single_candidate";
pub const COUNTER_COMPETITIVE_PERSISTED: &str = "competitive_persisted";
pub const COUNTER_PRUNED_UNLABELED: &str = "pruned_unlabeled_steps";
pub const COUNTER_PRUNED_EXCESS_LABELED: &str = "pruned_excess_labeled_steps";
pub const COUNTER_PRUNED_RECEIPTS: &str = "pruned_expired_receipts";
pub const COUNTER_TRIMMED_DUPLICATE_PAYLOADS: &str = "trimmed_duplicate_payloads";

pub const MS_PER_DAY: i64 = 86_400_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StepPersistence {
    AggregateCounterOnly,
    PersistCompetitive,
}

// @table:decisions object=StepPersistencePolicy module=nn-code-state-retention
// (is_competitive: valid_candidates >= 2) -> persistence disposition
const STEP_PERSISTENCE_POLICY: &[(bool, StepPersistence)] = &[
    (false, StepPersistence::AggregateCounterOnly),
    (true, StepPersistence::PersistCompetitive),
];

// @chip:circuit-pure
pub fn decide_step_persistence(valid_candidates: usize) -> Result<StepPersistence, String> {
    let competitive = valid_candidates >= 2;
    Ok(appsdk_table_engine::decide(
        STEP_PERSISTENCE_POLICY,
        appsdk_table_engine::Mode::Unique,
        |row| row.0 == competitive,
        |row| Ok(row.1),
    )
    .map_err(str::to_owned)?[0])
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StepRetentionAction {
    RetainAnchor,
    RetainLabeled,
    RetainUnlabeledRecent,
    PruneExcessLabeled,
    PruneStaleUnlabeled,
}

// @table:decisions object=StepRetentionPolicy module=nn-code-state-retention
// (is_anchor, is_labeled, within_budget) -> retention action
const STEP_RETENTION_POLICY: &[((bool, bool, bool), StepRetentionAction)] = &[
    ((true, false, false), StepRetentionAction::RetainAnchor),
    ((true, false, true), StepRetentionAction::RetainAnchor),
    ((true, true, false), StepRetentionAction::RetainAnchor),
    ((true, true, true), StepRetentionAction::RetainAnchor),
    ((false, true, true), StepRetentionAction::RetainLabeled),
    ((false, true, false), StepRetentionAction::PruneExcessLabeled),
    ((false, false, true), StepRetentionAction::RetainUnlabeledRecent),
    ((false, false, false), StepRetentionAction::PruneStaleUnlabeled),
];

// @chip:circuit-pure
pub fn decide_step_retention(
    is_anchor: bool,
    is_labeled: bool,
    within_budget: bool,
) -> Result<StepRetentionAction, String> {
    Ok(appsdk_table_engine::decide(
        STEP_RETENTION_POLICY,
        appsdk_table_engine::Mode::Unique,
        |row| row.0 == (is_anchor, is_labeled, within_budget),
        |row| Ok(row.1),
    )
    .map_err(str::to_owned)?[0])
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EpisodeReceiptAction {
    RetainProtected,
    RetainRecent,
    PruneExpired,
}

// @table:decisions object=EpisodeReceiptRetention module=nn-code-state-retention
// (is_protected: anchor|has_labeled|queued, within_age_and_cap) -> receipt action
const EPISODE_RECEIPT_RETENTION: &[((bool, bool), EpisodeReceiptAction)] = &[
    ((true, false), EpisodeReceiptAction::RetainProtected),
    ((true, true), EpisodeReceiptAction::RetainProtected),
    ((false, true), EpisodeReceiptAction::RetainRecent),
    ((false, false), EpisodeReceiptAction::PruneExpired),
];

// @chip:circuit-pure
pub fn decide_episode_receipt_retention(
    is_protected: bool,
    within_age_and_cap: bool,
) -> Result<EpisodeReceiptAction, String> {
    Ok(appsdk_table_engine::decide(
        EPISODE_RECEIPT_RETENTION,
        appsdk_table_engine::Mode::Unique,
        |row| row.0 == (is_protected, within_age_and_cap),
        |row| Ok(row.1),
    )
    .map_err(str::to_owned)?[0])
}

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn ensure_tables(db: &Db) -> Result<(), String> {
    db.exec(
        "CREATE TABLE IF NOT EXISTS decision_counters (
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
         );",
    )
}

pub fn increment_counter(db: &Db, key: &str, delta: i64, ts_ms: i64) -> Result<(), String> {
    if delta == 0 {
        return Ok(());
    }
    db.prepare(
        "INSERT INTO decision_counters (counter_key, count, updated_at_ms)
         VALUES (?1, ?2, ?3)
         ON CONFLICT(counter_key) DO UPDATE SET
           count = count + excluded.count,
           updated_at_ms = excluded.updated_at_ms",
    )?
    .bind_text(1, key)?
    .bind_i64(2, delta)?
    .bind_i64(3, ts_ms)?
    .exec_done()
}

pub fn read_counter(db: &Db, key: &str) -> i64 {
    db.prepare("SELECT count FROM decision_counters WHERE counter_key = ?1")
        .ok()
        .and_then(|st| {
            st.bind_text(1, key).ok()?;
            if st.step().ok() == Some(SQLITE_ROW) {
                Some(st.col_i64(0))
            } else {
                None
            }
        })
        .unwrap_or(0)
}

pub fn query_db_bytes(db: &Db) -> i64 {
    let page_count = db
        .prepare("PRAGMA page_count")
        .ok()
        .and_then(|s| (s.step().ok() == Some(SQLITE_ROW)).then(|| s.col_i64(0)))
        .unwrap_or(0);
    let page_size = db
        .prepare("PRAGMA page_size")
        .ok()
        .and_then(|s| (s.step().ok() == Some(SQLITE_ROW)).then(|| s.col_i64(0)))
        .unwrap_or(0);
    page_count.saturating_mul(page_size)
}

fn count_sql(db: &Db, sql: &str) -> i64 {
    db.prepare(sql)
        .ok()
        .and_then(|s| (s.step().ok() == Some(SQLITE_ROW)).then(|| s.col_i64(0)))
        .unwrap_or(0)
}

#[derive(Clone, Copy, Debug)]
pub struct CompactionOptions {
    pub max_labeled_steps: usize,
    pub max_unlabeled_steps: usize,
    pub retention_days: u64,
    pub max_receipt_episodes: usize,
    pub vacuum: bool,
}

impl CompactionOptions {
    pub fn explicit_compact() -> Self {
        Self {
            max_labeled_steps: DEFAULT_MAX_LABELED_STEPS,
            max_unlabeled_steps: DEFAULT_MAX_UNLABELED_COMPACT,
            retention_days: DEFAULT_RECEIPT_RETENTION_DAYS,
            max_receipt_episodes: DEFAULT_MAX_RECEIPT_EPISODES,
            vacuum: true,
        }
    }

    pub fn maintenance_tick() -> Self {
        Self {
            max_labeled_steps: DEFAULT_MAX_LABELED_STEPS,
            max_unlabeled_steps: DEFAULT_MAX_UNLABELED_TICK,
            retention_days: DEFAULT_RECEIPT_RETENTION_DAYS,
            max_receipt_episodes: DEFAULT_MAX_RECEIPT_EPISODES,
            vacuum: false,
        }
    }
}

#[derive(Clone, Debug, Default)]
pub struct CompactionReport {
    pub db_bytes_before: i64,
    pub db_bytes_after: i64,
    pub unlabeled_steps_pruned: usize,
    pub excess_labeled_steps_pruned: usize,
    pub duplicate_payloads_trimmed: usize,
    pub receipts_pruned: usize,
    pub episodes_pruned: usize,
    pub retained_labeled_steps: usize,
    pub retained_unlabeled_steps: usize,
    pub vacuumed: bool,
}

impl CompactionReport {
    pub fn to_json(&self, db_path: &std::path::Path) -> String {
        format!(
            "{{\"schema\":\"nnanything.nn-code.state-compact.v1\",\"status\":\"ok\",\"dbPath\":{},\"dbBytesBefore\":{},\"dbBytesAfter\":{},\"unlabeledStepsPruned\":{},\"excessLabeledStepsPruned\":{},\"duplicatePayloadsTrimmed\":{},\"receiptsPruned\":{},\"episodesPruned\":{},\"retainedLabeledSteps\":{},\"retainedUnlabeledSteps\":{},\"vacuumed\":{}}}",
            escape_json_str(&db_path.to_string_lossy()),
            self.db_bytes_before,
            self.db_bytes_after,
            self.unlabeled_steps_pruned,
            self.excess_labeled_steps_pruned,
            self.duplicate_payloads_trimmed,
            self.receipts_pruned,
            self.episodes_pruned,
            self.retained_labeled_steps,
            self.retained_unlabeled_steps,
            self.vacuumed,
        )
    }
}

fn has_column(db: &Db, table: &str, column: &str) -> bool {
    db.prepare(&format!("SELECT 1 FROM pragma_table_info('{table}') WHERE name=?1"))
        .ok()
        .and_then(|st| {
            st.bind_text(1, column).ok()?;
            Some(st.step().ok() == Some(SQLITE_ROW))
        })
        .unwrap_or(false)
}

pub fn is_anchor_episode_expr() -> &'static str {
    "(e.query_kind = 'curriculum_anchor' OR e.run_id LIKE 'anchor:%')"
}

pub fn compact_code_state(
    db: &Db,
    ts_ms: i64,
    opts: &CompactionOptions,
) -> Result<CompactionReport, String> {
    ensure_tables(db)?;
    let bytes_before = query_db_bytes(db);
    let mut report = CompactionReport {
        db_bytes_before: bytes_before,
        ..Default::default()
    };

    let has_label_col = has_column(db, "decision_steps", "label_status");
    let has_cands_col = has_column(db, "decision_steps", "candidates_json");
    let has_costs_col = has_column(db, "decision_steps", "candidate_costs_json");
    let labeled_pred = if has_label_col {
        "(d.oracle_allowed IS NOT NULL OR d.label_status = 'labeled')"
    } else {
        "(d.oracle_allowed IS NOT NULL)"
    };
    let anchor_pred = "(COALESCE(d.oracle_source,'') = 'curriculum_anchor' OR COALESCE(e.query_kind,'') = 'curriculum_anchor' OR d.run_id LIKE 'anchor:%')";

    let cutoff_ms = ts_ms.saturating_sub((opts.retention_days as i64).saturating_mul(MS_PER_DAY));

    db.with_tx(|| {
        // 1. Collect decision step groups newest-first and apply declarative STEP_RETENTION_POLICY.
        let mut step_groups: Vec<(String, i64, bool, bool)> = Vec::new();
        {
            let sql = format!(
                "SELECT d.run_id, d.step_idx,
                        MAX(CASE WHEN {anchor_pred} THEN 1 ELSE 0 END) AS is_anchor,
                        MAX(CASE WHEN {labeled_pred} THEN 1 ELSE 0 END) AS is_labeled,
                        COALESCE(e.started_at_ms, 0) AS started_ms
                 FROM decision_steps d
                 LEFT JOIN episodes e ON e.run_id = d.run_id
                 GROUP BY d.run_id, d.step_idx
                 ORDER BY started_ms DESC, d.run_id DESC, d.step_idx DESC"
            );
            let st = db.prepare(&sql)?;
            while st.step()? == SQLITE_ROW {
                step_groups.push((
                    st.col_text(0),
                    st.col_i64(1),
                    st.col_i64(2) != 0,
                    st.col_i64(3) != 0,
                ));
            }
        }

        let mut labeled_kept = 0usize;
        let mut unlabeled_kept = 0usize;

        db.exec(
            "DROP TABLE IF EXISTS temp.keep_steps;
             DROP TABLE IF EXISTS temp.keep_eps;
             CREATE TEMP TABLE keep_steps (
               run_id   TEXT NOT NULL,
               step_idx INTEGER NOT NULL,
               PRIMARY KEY (run_id, step_idx)
             );
             CREATE TEMP TABLE keep_eps (
               run_id TEXT PRIMARY KEY
             );",
        )?;

        let steps_before_total = count_sql(
            db,
            "SELECT COUNT(*) FROM (SELECT 1 FROM decision_steps GROUP BY run_id, step_idx)",
        ) as usize;

        for (rid, s_idx, is_anchor, is_labeled) in step_groups {
            let within = if is_labeled {
                labeled_kept < opts.max_labeled_steps
            } else {
                unlabeled_kept < opts.max_unlabeled_steps
            };
            let action = decide_step_retention(is_anchor, is_labeled, within)?;
            match action {
                StepRetentionAction::RetainAnchor => {
                    db.prepare("INSERT OR IGNORE INTO temp.keep_steps (run_id, step_idx) VALUES (?1, ?2)")?
                        .bind_text(1, &rid)?
                        .bind_i64(2, s_idx)?
                        .exec_done()?;
                    if is_labeled {
                        report.retained_labeled_steps += 1;
                    } else {
                        report.retained_unlabeled_steps += 1;
                    }
                }
                StepRetentionAction::RetainLabeled => {
                    db.prepare("INSERT OR IGNORE INTO temp.keep_steps (run_id, step_idx) VALUES (?1, ?2)")?
                        .bind_text(1, &rid)?
                        .bind_i64(2, s_idx)?
                        .exec_done()?;
                    labeled_kept += 1;
                    report.retained_labeled_steps += 1;
                }
                StepRetentionAction::RetainUnlabeledRecent => {
                    db.prepare("INSERT OR IGNORE INTO temp.keep_steps (run_id, step_idx) VALUES (?1, ?2)")?
                        .bind_text(1, &rid)?
                        .bind_i64(2, s_idx)?
                        .exec_done()?;
                    unlabeled_kept += 1;
                    report.retained_unlabeled_steps += 1;
                }
                StepRetentionAction::PruneExcessLabeled => {
                    report.excess_labeled_steps_pruned += 1;
                }
                StepRetentionAction::PruneStaleUnlabeled => {
                    report.unlabeled_steps_pruned += 1;
                }
            }
        }

        // Single-pass bulk set-based delete (eliminates O(N^2) per-row loops and FK-cascade stalls).
        if report.unlabeled_steps_pruned > 0 || report.excess_labeled_steps_pruned > 0 {
            let total_pruned_groups = report.unlabeled_steps_pruned + report.excess_labeled_steps_pruned;
            if total_pruned_groups == steps_before_total {
                db.exec("DELETE FROM decision_steps;")?;
            } else {
                db.exec(
                    "DELETE FROM decision_steps
                     WHERE NOT EXISTS (
                       SELECT 1 FROM temp.keep_steps k
                       WHERE k.run_id = decision_steps.run_id AND k.step_idx = decision_steps.step_idx
                     );",
                )?;
            }
        }

        // 2. Eliminate O(N^2) duplicate `candidates_json` and `candidate_costs_json` on non-anchor candidate rows.
        if has_cands_col {
            let trimmed = count_sql(
                db,
                "SELECT COUNT(*) FROM decision_steps WHERE cand_idx > 0 AND candidates_json IS NOT NULL",
            ) as usize;
            if trimmed > 0 {
                db.exec("UPDATE decision_steps SET candidates_json = NULL WHERE cand_idx > 0 AND candidates_json IS NOT NULL")?;
                report.duplicate_payloads_trimmed += trimmed;
            }
        }
        if has_costs_col {
            let trimmed = count_sql(
                db,
                "SELECT COUNT(*) FROM decision_steps WHERE cand_idx > 0 AND candidate_costs_json IS NOT NULL",
            ) as usize;
            if trimmed > 0 {
                db.exec("UPDATE decision_steps SET candidate_costs_json = NULL WHERE cand_idx > 0 AND candidate_costs_json IS NOT NULL")?;
                report.duplicate_payloads_trimmed += trimmed;
            }
        }

        // 3. Enforce bounded receipt retention via EPISODE_RECEIPT_RETENTION using bulk temp-table deletes.
        let mut ep_rows: Vec<(String, i64, bool, bool, bool)> = Vec::new();
        {
            let sql = format!(
                "SELECT e.run_id, e.started_at_ms,
                        CASE WHEN {} THEN 1 ELSE 0 END AS is_anchor,
                        CASE WHEN EXISTS (SELECT 1 FROM decision_steps d WHERE d.run_id = e.run_id AND {labeled_pred}) THEN 1 ELSE 0 END AS has_labeled,
                        e.flywheel_queued
                 FROM episodes e
                 ORDER BY e.started_at_ms DESC, e.run_id DESC",
                is_anchor_episode_expr()
            );
            let st = db.prepare(&sql)?;
            while st.step()? == SQLITE_ROW {
                ep_rows.push((
                    st.col_text(0),
                    st.col_i64(1),
                    st.col_i64(2) != 0,
                    st.col_i64(3) != 0,
                    st.col_i64(4) != 0,
                ));
            }
        }

        let mut kept_recent_episodes = 0usize;
        for (rid, started_ms, is_anchor, has_labeled, is_queued) in ep_rows {
            let is_protected = is_anchor || has_labeled || is_queued;
            let within_age_and_cap =
                started_ms >= cutoff_ms && kept_recent_episodes < opts.max_receipt_episodes;
            let action = decide_episode_receipt_retention(is_protected, within_age_and_cap)?;
            match action {
                EpisodeReceiptAction::RetainProtected => {
                    db.prepare("INSERT OR IGNORE INTO temp.keep_eps (run_id) VALUES (?1)")?
                        .bind_text(1, &rid)?
                        .exec_done()?;
                }
                EpisodeReceiptAction::RetainRecent => {
                    db.prepare("INSERT OR IGNORE INTO temp.keep_eps (run_id) VALUES (?1)")?
                        .bind_text(1, &rid)?
                        .exec_done()?;
                    kept_recent_episodes += 1;
                }
                EpisodeReceiptAction::PruneExpired => {
                    report.episodes_pruned += 1;
                }
            }
        }

        if report.episodes_pruned > 0 {
            report.receipts_pruned = count_sql(
                db,
                "SELECT COUNT(*) FROM receipts WHERE run_id NOT IN (SELECT run_id FROM temp.keep_eps)",
            ) as usize;
            db.exec(
                "DELETE FROM site_facts WHERE run_id NOT IN (SELECT run_id FROM temp.keep_eps);
                 DELETE FROM policy_states WHERE run_id NOT IN (SELECT run_id FROM temp.keep_eps);
                 DELETE FROM receipts WHERE run_id NOT IN (SELECT run_id FROM temp.keep_eps);
                 DELETE FROM blob_snapshots WHERE run_id NOT IN (SELECT run_id FROM temp.keep_eps);
                 DELETE FROM flywheel_sources WHERE run_id NOT IN (SELECT run_id FROM temp.keep_eps);
                 DELETE FROM flywheel_worktrees WHERE run_id NOT IN (SELECT run_id FROM temp.keep_eps);
                 DELETE FROM flywheel_replay_failures WHERE run_id NOT IN (SELECT run_id FROM temp.keep_eps);
                 DELETE FROM episodes WHERE run_id NOT IN (SELECT run_id FROM temp.keep_eps);",
            )?;
        }

        db.exec("DROP TABLE IF EXISTS temp.keep_steps; DROP TABLE IF EXISTS temp.keep_eps;")?;

        increment_counter(
            db,
            COUNTER_PRUNED_UNLABELED,
            report.unlabeled_steps_pruned as i64,
            ts_ms,
        )?;
        increment_counter(
            db,
            COUNTER_PRUNED_EXCESS_LABELED,
            report.excess_labeled_steps_pruned as i64,
            ts_ms,
        )?;
        increment_counter(
            db,
            COUNTER_PRUNED_RECEIPTS,
            report.receipts_pruned as i64,
            ts_ms,
        )?;
        increment_counter(
            db,
            COUNTER_TRIMMED_DUPLICATE_PAYLOADS,
            report.duplicate_payloads_trimmed as i64,
            ts_ms,
        )?;
        Ok(())
    })?;

    if opts.vacuum {
        db.exec("PRAGMA wal_checkpoint(TRUNCATE);")?;
        db.exec("VACUUM;")?;
        report.vacuumed = true;
    }

    report.db_bytes_after = query_db_bytes(db);
    Ok(report)
}

pub fn query_state_status(db: &Db, db_path: &std::path::Path) -> Result<String, String> {
    ensure_tables(db)?;
    let db_bytes = query_db_bytes(db);
    let has_label_col = has_column(db, "decision_steps", "label_status");
    let labeled_rows = if has_label_col {
        count_sql(
            db,
            "SELECT COUNT(*) FROM decision_steps WHERE oracle_allowed IS NOT NULL OR label_status = 'labeled'",
        )
    } else {
        count_sql(
            db,
            "SELECT COUNT(*) FROM decision_steps WHERE oracle_allowed IS NOT NULL",
        )
    };
    let unlabeled_rows = count_sql(db, "SELECT COUNT(*) FROM decision_steps") - labeled_rows;
    let total_steps = count_sql(db, "SELECT COUNT(*) FROM decision_steps");
    let episodes = count_sql(db, "SELECT COUNT(*) FROM episodes");
    let receipts = count_sql(db, "SELECT COUNT(*) FROM receipts");
    let blobs = count_sql(db, "SELECT COUNT(*) FROM blob_snapshots");
    let single_cnt = read_counter(db, COUNTER_DETERMINISTIC_SINGLE);
    let comp_cnt = read_counter(db, COUNTER_COMPETITIVE_PERSISTED);
    let pruned_unlab = read_counter(db, COUNTER_PRUNED_UNLABELED);
    let pruned_lab = read_counter(db, COUNTER_PRUNED_EXCESS_LABELED);
    let pruned_rec = read_counter(db, COUNTER_PRUNED_RECEIPTS);
    let trimmed_dup = read_counter(db, COUNTER_TRIMMED_DUPLICATE_PAYLOADS);

    Ok(format!(
        "{{\"schema\":\"nnanything.nn-code.state-status.v1\",\"status\":\"ok\",\"dbPath\":{},\"dbBytes\":{db_bytes},\"episodes\":{episodes},\"receipts\":{receipts},\"blobSnapshots\":{blobs},\"decisionSteps\":{{\"total\":{total_steps},\"labeled\":{labeled_rows},\"unlabeled\":{unlabeled_rows}}},\"counters\":{{\"deterministicSingleCandidate\":{single_cnt},\"competitivePersisted\":{comp_cnt},\"prunedUnlabeledSteps\":{pruned_unlab},\"prunedExcessLabeledSteps\":{pruned_lab},\"prunedExpiredReceipts\":{pruned_rec},\"trimmedDuplicatePayloads\":{trimmed_dup}}}}}",
        escape_json_str(&db_path.to_string_lossy()),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::PathBuf;

    fn temp_db(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "nn-code-retention-{tag}-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir.join("state.sqlite3")
    }

    #[test]
    fn persistence_gate_aggregates_single_and_persists_competitive() {
        assert_eq!(decide_step_persistence(0).unwrap(), StepPersistence::AggregateCounterOnly);
        assert_eq!(decide_step_persistence(1).unwrap(), StepPersistence::AggregateCounterOnly);
        assert_eq!(decide_step_persistence(2).unwrap(), StepPersistence::PersistCompetitive);
        assert_eq!(decide_step_persistence(16).unwrap(), StepPersistence::PersistCompetitive);
    }

    #[test]
    fn retention_tables_always_protect_anchors_and_bound_backlog() {
        assert_eq!(decide_step_retention(true, false, false).unwrap(), StepRetentionAction::RetainAnchor);
        assert_eq!(decide_step_retention(true, true, false).unwrap(), StepRetentionAction::RetainAnchor);
        assert_eq!(decide_step_retention(false, true, true).unwrap(), StepRetentionAction::RetainLabeled);
        assert_eq!(decide_step_retention(false, true, false).unwrap(), StepRetentionAction::PruneExcessLabeled);
        assert_eq!(decide_step_retention(false, false, true).unwrap(), StepRetentionAction::RetainUnlabeledRecent);
        assert_eq!(decide_step_retention(false, false, false).unwrap(), StepRetentionAction::PruneStaleUnlabeled);
        assert_eq!(decide_episode_receipt_retention(true, false).unwrap(), EpisodeReceiptAction::RetainProtected);
        assert_eq!(decide_episode_receipt_retention(false, true).unwrap(), EpisodeReceiptAction::RetainRecent);
        assert_eq!(decide_episode_receipt_retention(false, false).unwrap(), EpisodeReceiptAction::PruneExpired);
    }

    #[test]
    fn compaction_prunes_unlabeled_dedups_payloads_and_preserves_anchors_and_recent_labeled() {
        let path = temp_db("compact");
        let db = Db::open_unified(&path).unwrap();
        let _ = crate::flywheel::nn_code_state_migration::migrate_nn_code_state(&db).unwrap();
        let now = 1_800_000_000_000i64;
        let old = now - 10 * MS_PER_DAY;
        db.exec(&format!(
            "INSERT INTO episodes(run_id,repo_id,repo_root,query_kind,target_symbol,language_filter,authorized_scopes,result_mode,max_depth,max_steps,steps_executed,model_id,model_blake3,status,flywheel_queued,started_at_ms,duration_ms)
             VALUES
               ('anchor:s1','r','/r','symbols','a','ts','[\".\"]','one',1,8,1,'m','d','achieved',0,{old},1),
               ('ep-lab-old','r','/r','symbols','b','ts','[\".\"]','one',1,8,1,'m','d','achieved',0,{old},1),
               ('ep-lab-new','r','/r','symbols','c','ts','[\".\"]','one',1,8,1,'m','d','achieved',0,{now},1),
               ('ep-unlab','r','/r','symbols','d','ts','[\".\"]','one',1,8,1,'m','d','achieved',0,{now},1),
               ('ep-old-rec','r','/r','files','e','ts','[\".\"]','one',1,8,1,'m','d','achieved',0,{old},1);
             INSERT INTO receipts(receipt_id,run_id,step_idx,op,target_arg,truncated,exit_code,raw_payload,created_at_ms)
             VALUES
               ('r-anc','anchor:s1',0,'RG_EXACT','{{}}',0,0,'{{}}',{old}),
               ('r-old','ep-old-rec',0,'FILES','{{}}',0,0,'{{}}',{old});
             INSERT INTO decision_steps(run_id,step_idx,cand_idx,candidate_ref,op,target_arg,features_blob,model_score,is_selected,candidates_json,candidate_costs_json,oracle_allowed,oracle_source,label_status)
             VALUES
               ('anchor:s1',0,0,'c0','RG_EXACT','{{}}',x'00',1.0,1,'[]','[]',1,'curriculum_anchor','labeled'),
               ('ep-lab-old',0,0,'c0','RG_EXACT','{{}}',x'00',1.0,1,'[big]','[big]',1,'same_verifier_source_v3','labeled'),
               ('ep-lab-new',0,0,'c0','RG_EXACT','{{}}',x'00',1.0,1,'[keep0]','[keep0]',1,'same_verifier_source_v3','labeled'),
               ('ep-lab-new',0,1,'c1','RG_CONFIG','{{}}',x'00',0.1,0,'[dup1]','[dup1]',0,'same_verifier_source_v3','labeled'),
               ('ep-unlab',0,0,'c0','RG_EXACT','{{}}',x'00',1.0,1,'[u0]','[u0]',NULL,NULL,NULL),
               ('ep-unlab',0,1,'c1','RG_CONFIG','{{}}',x'00',0.1,0,'[u1]','[u1]',NULL,NULL,NULL);"
        ))
        .unwrap();

        let opts = CompactionOptions {
            max_labeled_steps: 1,
            max_unlabeled_steps: 0,
            retention_days: 7,
            max_receipt_episodes: 100,
            vacuum: true,
        };
        let rep = compact_code_state(&db, now, &opts).unwrap();
        assert!(rep.vacuumed);
        assert_eq!(rep.unlabeled_steps_pruned, 1);
        assert_eq!(rep.excess_labeled_steps_pruned, 1);
        assert_eq!(rep.duplicate_payloads_trimmed, 2);
        assert_eq!(rep.receipts_pruned, 1);
        assert_eq!(rep.episodes_pruned, 2); // ep-old-rec + ep-lab-old (its excess labeled step was pruned)
        assert_eq!(rep.retained_labeled_steps, 2); // anchor + ep-lab-new

        // Verify duplicate payloads on cand_idx > 0 were nulled while cand_idx = 0 retained.
        let st = db
            .prepare("SELECT cand_idx, candidates_json, candidate_costs_json FROM decision_steps WHERE run_id='ep-lab-new' ORDER BY cand_idx")
            .unwrap();
        assert_eq!(st.step().unwrap(), SQLITE_ROW);
        assert_eq!(st.col_i64(0), 0);
        assert_eq!(st.col_opt_text(1).as_deref(), Some("[keep0]"));
        assert_eq!(st.step().unwrap(), SQLITE_ROW);
        assert_eq!(st.col_i64(0), 1);
        assert!(st.col_is_null(1));
        assert!(st.col_is_null(2));

        // Verify anchor survived.
        assert_eq!(count_sql(&db, "SELECT COUNT(*) FROM decision_steps WHERE run_id='anchor:s1'"), 1);
        assert_eq!(count_sql(&db, "SELECT COUNT(*) FROM decision_steps WHERE run_id='ep-unlab'"), 0);
        assert_eq!(count_sql(&db, "SELECT COUNT(*) FROM decision_steps WHERE run_id='ep-lab-old'"), 0);
        assert_eq!(count_sql(&db, "SELECT COUNT(*) FROM receipts WHERE run_id='ep-old-rec'"), 0);

        drop(st);
        drop(db);
        let _ = fs::remove_dir_all(path.parent().unwrap());
    }
}
