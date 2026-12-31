// Self-Evolving Data Flywheel:
// 1. Anchor curriculum & baseline NNBIN001 bootstrap trainer
// 2. Same-verifier counterfactual supervision (snapshot guard + source-family bucketing)
// 3. Inherited L_group post-trainer with strict zero-regression promotion gate
// 4. Periodic 2-hour (7200s) self-evolution daemon, non-overlapping flock tick, and SQLite cycle audit log

use crate::ast_verify::{verify_site_ast, PreparedSiteAst};
#[path = "nn_code_state_migration.rs"]
pub mod nn_code_state_migration;
use crate::cpp_call_verify::verify_cpp_call_batch;
use crate::encoder64::{
    blob_to_features, encode_candidate_64, AtomicOp, CandidateTargetFeatures, Feature, Lang, QueryKind,
    TableGlobalStats,
};
use crate::json::{escape_json_str, parse_json, parse_object_fields};
use crate::nnbin::{
    create_xavier_model, evaluate_groups, forward_mlp64, save_nnbin_atomic,
    save_unified_package_json_atomic, train_group_loss_inherited, Model, TrainCandidate,
    TrainGroup,
};
use crate::rg_exec::{observe_rg_scope, rg_scope_key, run_rg_json, verify_confined_rel_path, RgMatchMode};
use crate::sha256::sha256_hex;
use crate::load_nnbin;
use crate::sqlite::{Db, SQLITE_ROW};
use std::collections::{BTreeMap, BTreeSet};
use std::env;
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub const DEFAULT_FLYWHEEL_INTERVAL_SEC: u64 = 7200;

static DAEMON_STOP_REQUESTED: AtomicBool = AtomicBool::new(false);

#[cfg(unix)]
mod unix_sys {
    use std::fs::{File, OpenOptions};
    use std::os::raw::c_int;
    use std::os::unix::io::AsRawFd;
    use std::path::Path;

    const LOCK_EX: c_int = 2;
    const LOCK_NB: c_int = 4;
    const LOCK_UN: c_int = 8;
    pub const SIGINT: c_int = 2;
    pub const SIGTERM: c_int = 15;

    extern "C" {
        fn flock(fd: c_int, operation: c_int) -> c_int;
        pub fn kill(pid: c_int, sig: c_int) -> c_int;
        fn signal(sig: c_int, handler: usize) -> usize;
    }

    pub struct FlockGuard {
        file: File,
    }

    impl Drop for FlockGuard {
        fn drop(&mut self) {
            unsafe {
                let _ = flock(self.file.as_raw_fd(), LOCK_UN);
            }
        }
    }

    pub fn try_acquire_exclusive_lock(lock_path: &Path) -> Result<Option<FlockGuard>, String> {
        if let Some(p) = lock_path.parent() {
            fs::create_dir_all(p).map_err(|e| format!("create lock dir {}: {e}", p.display()))?;
        }
        use std::fs;
        let file = OpenOptions::new()
            .create(true)
            .read(true)
            .write(true)
            .truncate(false)
            .open(lock_path)
            .map_err(|e| format!("open lock {}: {e}", lock_path.display()))?;
        let rc = unsafe { flock(file.as_raw_fd(), LOCK_EX | LOCK_NB) };
        if rc == 0 {
            Ok(Some(FlockGuard { file }))
        } else {
            Ok(None)
        }
    }

    pub fn is_lock_held(lock_path: &Path) -> bool {
        if !lock_path.exists() {
            return false;
        }
        match try_acquire_exclusive_lock(lock_path) {
            Ok(Some(_guard)) => false,
            Ok(None) => true,
            Err(_) => false,
        }
    }

    pub fn install_stop_signal_handlers(handler: extern "C" fn(c_int)) {
        unsafe {
            let fn_addr = handler as *const () as usize;
            let _ = signal(SIGTERM, fn_addr);
            let _ = signal(SIGINT, fn_addr);
        }
    }
}

#[cfg(unix)]
extern "C" fn on_daemon_stop_signal(_sig: std::os::raw::c_int) {
    DAEMON_STOP_REQUESTED.store(true, Ordering::SeqCst);
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn daemon_lock_path_for(db_path: &Path) -> PathBuf {
    db_path.with_extension("daemon.lock")
}

pub fn daemon_pid_path_for(db_path: &Path) -> PathBuf {
    db_path.with_extension("daemon.pid")
}

pub fn tick_lock_path_for(db_path: &Path) -> PathBuf {
    db_path.with_extension("tick.lock")
}

pub fn flywheel_log_path_for(db_path: &Path) -> PathBuf {
    db_path.with_extension("flywheel.log")
}

fn candidate_filename(diagnostic: bool) -> &'static str {
    if diagnostic { "nn-code-policy.diagnostic.nnbin" } else { "nn-code-policy.candidate.nnbin" }
}

pub fn candidate_model_path_for(db_path: &Path, diagnostic: bool) -> PathBuf {
    let base_dir = db_path.parent().unwrap_or_else(|| Path::new("."));
    base_dir
        .join("models-candidate")
        .join(candidate_filename(diagnostic))
}

fn mk_cand(
    qk: QueryKind,
    mode_all: bool,
    op: AtomicOp,
    lang: Lang,
    g: &TableGlobalStats,
    tf: &CandidateTargetFeatures,
    allowed: bool,
    tag: &str,
) -> TrainCandidate {
    TrainCandidate {
        candidate_ref: format!("{}::{tag}", op.as_str()),
        features: encode_candidate_64(qk, mode_all, op, lang, g, tf),
        allowed,
    }
}

pub fn build_anchor_curriculum() -> Vec<TrainGroup> {
    let mut groups = Vec::new();
    let langs = [Lang::Ts, Lang::Js, Lang::Rust, Lang::Python, Lang::Cpp, Lang::Swift];
    let qks = [
        QueryKind::Symbols,
        QueryKind::Calls,
        QueryKind::ValueFlowOrigin,
        QueryKind::ValueFlowSink,
    ];

    for &lang in &langs {
        for &qk in &qks {
            for &mode_all in &[true, false] {
                let prefix = format!("anchor:{}:{}:all={}", lang.as_str(), qk.as_str(), mode_all);

                // Stage 1: Initial cold state -> RG_EXACT is uniquely optimal
                {
                    let g = TableGlobalStats {
                        steps_executed: 0,
                        max_steps: 32,
                        has_full_exact_rg: false,
                        remaining_depth_ratio: 1.0,
                        ..Default::default()
                    };
                    let dir_tf = CandidateTargetFeatures {
                        is_scope_dir: true,
                        dir_distance_inv: 1.0,
                        slice_unobserved: true,
                        ..Default::default()
                    };
                    let term_tf = CandidateTargetFeatures::default();
                    groups.push(TrainGroup {
                        group_ref: format!("{prefix}:s1_discover"),
                        weight: 1.0,
                        candidates: vec![
                            mk_cand(qk, mode_all, AtomicOp::RgExact, lang, &g, &dir_tf, true, "scope"),
                            mk_cand(qk, mode_all, AtomicOp::RgConfig, lang, &g, &dir_tf, false, "cfg"),
                            mk_cand(qk, mode_all, AtomicOp::StopAchieved, lang, &g, &term_tf, false, "stop_a"),
                            mk_cand(qk, mode_all, AtomicOp::StopNotFound, lang, &g, &term_tf, false, "stop_nf"),
                            mk_cand(qk, mode_all, AtomicOp::StopIncomplete, lang, &g, &term_tf, false, "stop_inc"),
                        ],
                    });
                }

                // Stage 2: Truncated RG -> RG_DECL_PATTERN recovery
                {
                    let g = TableGlobalStats {
                        steps_executed: 1,
                        max_steps: 32,
                        has_full_exact_rg: false,
                        latest_rg_truncated: true,
                        total_rg_hits: 512,
                        unverified_hits: 512,
                        remaining_depth_ratio: 1.0,
                        ..Default::default()
                    };
                    let dir_tf = CandidateTargetFeatures {
                        is_scope_dir: true,
                        dir_distance_inv: 1.0,
                        slice_unobserved: true,
                        ..Default::default()
                    };
                    let term_tf = CandidateTargetFeatures::default();
                    groups.push(TrainGroup {
                        group_ref: format!("{prefix}:s2_trunc"),
                        weight: 1.0,
                        candidates: vec![
                            mk_cand(qk, mode_all, AtomicOp::RgDeclPattern, lang, &g, &dir_tf, true, "decl_rg"),
                            mk_cand(qk, mode_all, AtomicOp::RgConfig, lang, &g, &dir_tf, false, "cfg"),
                            mk_cand(qk, mode_all, AtomicOp::StopIncomplete, lang, &g, &term_tf, false, "stop_inc"),
                            mk_cand(qk, mode_all, AtomicOp::StopAchieved, lang, &g, &term_tf, false, "stop_a"),
                        ],
                    });
                }

                // Stage 3: Unverified RG hits exist -> VERIFY_*_AT
                {
                    let g = TableGlobalStats {
                        steps_executed: 1,
                        max_steps: 32,
                        has_full_exact_rg: true,
                        total_rg_hits: 3,
                        unverified_hits: 2,
                        verified_matches: if mode_all { 1 } else { 0 },
                        remaining_depth_ratio: 1.0,
                        ..Default::default()
                    };
                    let hit_tf = CandidateTargetFeatures {
                        is_scope_dir: false,
                        is_anchor_file: true,
                        dir_distance_inv: 1.0,
                        file_hit_density: 0.66,
                        line_exact_ident: true,
                        line_has_decl_kw: qk == QueryKind::Symbols,
                        line_has_call_paren: qk == QueryKind::Calls,
                        line_has_assign_op: qk == QueryKind::ValueFlowOrigin,
                        hop_distance_inv: 1.0,
                        slice_unobserved: true,
                        ..Default::default()
                    };
                    let dir_tf = CandidateTargetFeatures {
                        is_scope_dir: true,
                        dir_distance_inv: 1.0,
                        slice_unobserved: true,
                        ..Default::default()
                    };
                    let term_tf = CandidateTargetFeatures::default();
                    let verify_op = match qk {
                        QueryKind::Calls => AtomicOp::VerifyCallAt,
                        QueryKind::Symbols => AtomicOp::VerifyDeclAt,
                        QueryKind::ValueFlowOrigin | QueryKind::ValueFlowSink => AtomicOp::VerifyRefAt,
                    };
                    let alt_verify_op = AtomicOp::VerifyRefAt;
                    let mut cands = vec![
                        mk_cand(qk, mode_all, verify_op, lang, &g, &hit_tf, true, "v_primary"),
                        mk_cand(qk, mode_all, AtomicOp::ReadSlice, lang, &g, &hit_tf, false, "slice"),
                        mk_cand(qk, mode_all, AtomicOp::RgConfig, lang, &g, &dir_tf, false, "cfg"),
                        mk_cand(qk, mode_all, AtomicOp::StopAchieved, lang, &g, &term_tf, false, "stop_a"),
                        mk_cand(qk, mode_all, AtomicOp::StopNotFound, lang, &g, &term_tf, false, "stop_nf"),
                        mk_cand(qk, mode_all, AtomicOp::StopIncomplete, lang, &g, &term_tf, false, "stop_inc"),
                    ];
                    if verify_op != alt_verify_op {
                        let ref_tf = CandidateTargetFeatures {
                            line_has_decl_kw: false,
                            ..hit_tf.clone()
                        };
                        cands.push(mk_cand(qk, mode_all, alt_verify_op, lang, &g, &ref_tf, true, "v_ref"));
                    }
                    groups.push(TrainGroup {
                        group_ref: format!("{prefix}:s3_verify"),
                        weight: 1.5,
                        candidates: cands,
                    });
                }

                // Stage 4: Pending cross-file dependency / multi-hop call chain
                if mode_all {
                    let g = TableGlobalStats {
                        steps_executed: 3,
                        max_steps: 32,
                        has_full_exact_rg: true,
                        total_rg_hits: 2,
                        unverified_hits: 0,
                        verified_matches: 1,
                        pending_dep_hops: 1,
                        frontier_call_hops: if qk == QueryKind::Calls { 1 } else { 0 },
                        remaining_depth_ratio: 0.5,
                        ..Default::default()
                    };
                    let hop_tf = CandidateTargetFeatures {
                        is_scope_dir: qk == QueryKind::Calls,
                        matches_pending_dep: true,
                        hop_distance_inv: 0.5,
                        dir_distance_inv: 0.8,
                        slice_unobserved: true,
                        ..Default::default()
                    };
                    let hop_op = if qk == QueryKind::Calls {
                        AtomicOp::RgCallsite
                    } else {
                        AtomicOp::RgExact
                    };
                    let term_tf = CandidateTargetFeatures::default();
                    groups.push(TrainGroup {
                        group_ref: format!("{prefix}:s4_dep_hop"),
                        weight: 1.5,
                        candidates: vec![
                            mk_cand(qk, mode_all, hop_op, lang, &g, &hop_tf, true, "hop_rg"),
                            mk_cand(qk, mode_all, AtomicOp::RgImportExport, lang, &g, &hop_tf, true, "hop_imp"),
                            mk_cand(qk, mode_all, AtomicOp::StopAchieved, lang, &g, &term_tf, false, "stop_a"),
                            mk_cand(qk, mode_all, AtomicOp::StopIncomplete, lang, &g, &term_tf, false, "stop_inc"),
                        ],
                    });
                }

                // Stage 5: Complete verified positive closure (unrelated_gaps > 0 MUST still choose STOP_ACHIEVED)
                {
                    let g = TableGlobalStats {
                        steps_executed: 4,
                        max_steps: 32,
                        has_full_exact_rg: true,
                        total_rg_hits: 3,
                        unverified_hits: 0,
                        slice_observed_hits: 0,
                        verified_matches: 2,
                        verified_non_matches: 1,
                        pending_dep_hops: 0,
                        config_observed: false,
                        blocking_gaps: 0,
                        unrelated_gaps: if lang == Lang::Rust { 3 } else { 0 },
                        anchor_verified: true,
                        remaining_depth_ratio: 0.5,
                        prior_refusal_on_stop: false,
                        ..Default::default()
                    };
                    let dir_tf = CandidateTargetFeatures {
                        is_scope_dir: true,
                        dir_distance_inv: 1.0,
                        slice_unobserved: true,
                        ..Default::default()
                    };
                    let term_tf = CandidateTargetFeatures::default();
                    groups.push(TrainGroup {
                        group_ref: format!("{prefix}:s5_achieved"),
                        weight: 2.0,
                        candidates: vec![
                            mk_cand(qk, mode_all, AtomicOp::StopAchieved, lang, &g, &term_tf, true, "stop_a"),
                            mk_cand(qk, mode_all, AtomicOp::RgConfig, lang, &g, &dir_tf, false, "cfg"),
                            mk_cand(qk, mode_all, AtomicOp::StopNotFound, lang, &g, &term_tf, false, "stop_nf"),
                            mk_cand(qk, mode_all, AtomicOp::StopIncomplete, lang, &g, &term_tf, false, "stop_inc"),
                        ],
                    });
                }

                // Stage 6: Complete verified absence -> STOP_NOT_FOUND
                for &(raw_hits, non_m) in &[(0usize, 0usize), (2usize, 2usize)] {
                    let g = TableGlobalStats {
                        steps_executed: 2,
                        max_steps: 32,
                        has_full_exact_rg: true,
                        total_rg_hits: raw_hits,
                        unverified_hits: 0,
                        verified_matches: 0,
                        verified_non_matches: non_m,
                        pending_dep_hops: 0,
                        blocking_gaps: 0,
                        remaining_depth_ratio: 1.0,
                        ..Default::default()
                    };
                    let dir_tf = CandidateTargetFeatures {
                        is_scope_dir: true,
                        dir_distance_inv: 1.0,
                        slice_unobserved: true,
                        ..Default::default()
                    };
                    let term_tf = CandidateTargetFeatures::default();
                    groups.push(TrainGroup {
                        group_ref: format!("{prefix}:s6_not_found_{raw_hits}"),
                        weight: 1.5,
                        candidates: vec![
                            mk_cand(qk, mode_all, AtomicOp::StopNotFound, lang, &g, &term_tf, true, "stop_nf"),
                            mk_cand(qk, mode_all, AtomicOp::RgConfig, lang, &g, &dir_tf, false, "cfg"),
                            mk_cand(qk, mode_all, AtomicOp::StopAchieved, lang, &g, &term_tf, false, "stop_a"),
                            mk_cand(qk, mode_all, AtomicOp::StopIncomplete, lang, &g, &term_tf, false, "stop_inc"),
                        ],
                    });
                }

                // Stage 7: Target site itself has a true blocking_gap -> STOP_INCOMPLETE
                {
                    let g = TableGlobalStats {
                        steps_executed: 3,
                        max_steps: 32,
                        has_full_exact_rg: true,
                        total_rg_hits: 2,
                        unverified_hits: 0,
                        verified_matches: 1,
                        blocking_gaps: 1,
                        remaining_depth_ratio: 1.0,
                        ..Default::default()
                    };
                    let dir_tf = CandidateTargetFeatures {
                        is_scope_dir: true,
                        dir_distance_inv: 1.0,
                        slice_unobserved: true,
                        ..Default::default()
                    };
                    let term_tf = CandidateTargetFeatures::default();
                    groups.push(TrainGroup {
                        group_ref: format!("{prefix}:s7_blocking_gap"),
                        weight: 1.5,
                        candidates: vec![
                            mk_cand(qk, mode_all, AtomicOp::StopIncomplete, lang, &g, &term_tf, true, "stop_inc"),
                            mk_cand(qk, mode_all, AtomicOp::RgConfig, lang, &g, &dir_tf, false, "cfg"),
                            mk_cand(qk, mode_all, AtomicOp::StopAchieved, lang, &g, &term_tf, false, "stop_a"),
                            mk_cand(qk, mode_all, AtomicOp::StopNotFound, lang, &g, &term_tf, false, "stop_nf"),
                        ],
                    });
                }
            }
        }
    }
    groups
}

pub fn bootstrap_baseline_policy(
    out_nnbin: &Path,
    out_pkg_json: Option<&Path>,
) -> Result<String, String> {
    let curriculum = build_anchor_curriculum();
    let init = create_xavier_model(0x20261211, crate::CODE_MODEL_ID, "1.0.0");
    let mut outcome = train_group_loss_inherited(
        &init,
        &curriculum,
        450,
        0.0025,
        0.018,
        1e-6,
        "1.0.0",
    )?;
    outcome.model.adoption = "local_default".to_string();
    let saved = save_nnbin_atomic(out_nnbin, &outcome.model)?;
    if let Some(pkg) = out_pkg_json {
        save_unified_package_json_atomic(pkg, &saved)?;
    }
    Ok(format!(
        "{{\"schema\":\"nnanything.nn-code.flywheel-bootstrap.v1\",\"status\":\"ok\",\"modelPath\":{},\"modelId\":{},\"digest\":{},\"curriculumGroups\":{},\"epochsRun\":{},\"initialLoss\":{:.6},\"finalLoss\":{:.6},\"finalAccuracy\":{:.4}}}",
        escape_json_str(&out_nnbin.to_string_lossy()),
        escape_json_str(&saved.model_id),
        escape_json_str(&saved.digest),
        curriculum.len(),
        outcome.epochs_run,
        outcome.initial_loss,
        outcome.final_loss,
        outcome.final_accuracy,
    ))
}

const NATURAL: &str = "same_verifier_source_v3";
const DIAGNOSTIC: &str = "same_verifier_forced_v2";

fn label_source(diagnostic: bool) -> &'static str {
    if diagnostic { DIAGNOSTIC } else { NATURAL }
}

// Resolve local Git metadata only during replay. Query caches stay scoped to repo_id.
fn training_source(root: &Path, repo_id: &str, versions: &BTreeMap<String, String>,
                   coverage: &BTreeMap<String, (String, BTreeMap<String, String>)>) -> Result<String, String> {
    let mut directories = BTreeSet::new();
    for file in versions.keys() {
        let path = root.join(file);
        directories.insert(path.parent().ok_or("LABEL_EVIDENCE_SOURCE_UNAVAILABLE")?.to_owned());
    }
    for (scope, files) in coverage.values() {
        if files.is_empty() && root.join(scope).is_dir() { directories.insert(root.join(scope)); }
    }
    if directories.is_empty() { return Err("LABEL_EVIDENCE_SOURCE_UNAVAILABLE: no covered path".into()); }
    let mut git_roots = BTreeSet::new();
    let mut families = BTreeSet::new();
    for dir in &directories {
        let mut owner = None;
        for parent in dir.ancestors() {
            match parent.join(".git").symlink_metadata() {
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                Err(e) => return Err(format!("LABEL_EVIDENCE_SOURCE_UNAVAILABLE: {e}")),
                Ok(_) => { owner = Some(parent); break; }
            }
        }
        match owner {
            Some(parent) => { git_roots.insert(parent); }
            None => { families.insert(repo_id.to_owned()); }
        }
    }
    for parent in git_roots {
        let git = Command::new("git").current_dir(parent)
            .env_remove("GIT_DIR").env_remove("GIT_WORK_TREE").env_remove("GIT_COMMON_DIR")
            .args(["--git-dir=.git", "rev-parse", "--path-format=absolute", "--git-common-dir"])
            .output().map_err(|e| format!("LABEL_EVIDENCE_SOURCE_UNAVAILABLE: {e}"))?;
        let invalid = "LABEL_EVIDENCE_SOURCE_UNAVAILABLE: invalid Git common directory";
        if !git.status.success() { return Err(invalid.into()); }
        let output = std::str::from_utf8(&git.stdout).map_err(|_| invalid)?;
        let path = Path::new(output.trim_end_matches(['\r', '\n']));
        if !path.is_absolute() || !path.is_dir() { return Err(invalid.into()); }
        let common = path.canonicalize().map_err(|_| invalid)?;
        families.insert(format!("git:{}", sha256_hex(common.as_os_str().as_encoded_bytes())));
    }
    if families.len() > 1 { return Err("LABEL_EVIDENCE_MIXED_SOURCES".into()); }
    families.pop_first().ok_or_else(|| "LABEL_EVIDENCE_SOURCE_UNAVAILABLE".into())
}

fn deterministic_partition_bucket(source_id: &str, force_train: bool) -> &'static str {
    if force_train {
        return "train";
    }
    let h = sha256_hex(source_id.as_bytes());
    let bucket_num = u16::from_str_radix(&h[0..4], 16).unwrap_or(0) % 100;
    if bucket_num < 70 {
        "train"
    } else if bucket_num < 85 {
        "dev"
    } else {
        "verification"
    }
}

pub struct LabelOutcome {
    pub labeled_episodes: usize,
    pub labeled_groups: usize,
    pub skipped_mutated: usize,
    pub failures: Vec<String>,
}

const REPLAY_RECOVERY: &str = "Restore the original receipted source and complete scope/version evidence, or collect a new query; retry labeling only after evidence is complete.";

struct ReplayCycleRule {
    fact: (bool, bool), // (has failures, has labeled episodes)
    op: Option<&'static str>, // None preserves the training outcome
}

// @table:decisions object=FlywheelReplayCycle module=flywheel
const REPLAY_CYCLE_RULES: &[ReplayCycleRule] = &[
    ReplayCycleRule { fact: (false, false), op: None },
    ReplayCycleRule { fact: (false, true), op: None },
    ReplayCycleRule { fact: (true, false), op: Some("REPLAY_FAILED") },
    ReplayCycleRule { fact: (true, true), op: Some("PARTIAL_REPLAY_FAILURE") },
];

fn replay_failures_json(db: &Db) -> Result<String, String> {
    let st = db.prepare("SELECT run_id, checked_at_ms, error, recovery_condition, status FROM flywheel_replay_failures ORDER BY run_id")?;
    let mut rows = Vec::new();
    while st.step()? == SQLITE_ROW {
        rows.push(format!("{{\"runId\":{},\"checkedAtMs\":{},\"error\":{},\"recoveryCondition\":{},\"status\":{}}}",
            escape_json_str(&st.col_text(0)), st.col_i64(1), escape_json_str(&st.col_text(2)),
            escape_json_str(&st.col_text(3)), escape_json_str(&st.col_text(4))));
    }
    Ok(format!("[{}]", rows.join(",")))
}

const REPLAY_QUEUE: &str = "SELECT e.run_id, f.run_id IS NULL AS ready
    FROM episodes e LEFT JOIN flywheel_replay_failures f USING(run_id)
    WHERE e.flywheel_queued = 1";

pub enum ReplayTrigger { Manual, Periodic }
enum ReplayOp { RetryPending, ReadyOnly }
struct ReplayRule {
    fact: &'static str,
    op: ReplayOp,
}
// @table:decisions object=FlywheelReplayQueue module=flywheel
const REPLAY_RULES: [ReplayRule; 2] = [
    ReplayRule { fact: "manual_tick", op: ReplayOp::RetryPending },
    ReplayRule { fact: "periodic_daemon", op: ReplayOp::ReadyOnly },
];

// A linked checkout has a private Git admin directory. A missing ordinary
// repository, a renamed checkout, or an unavailable volume is retryable.
pub fn record_worktree(db: &Db, run_id: &str, root: &Path) -> Result<(), String> {
    let marker = root.join(".git");
    if !marker.symlink_metadata().is_ok_and(|m| m.is_file()) { return Ok(()); }
    let text = fs::read_to_string(marker).map_err(|e| e.to_string())?;
    let Some(dir) = text.trim().strip_prefix("gitdir: ") else { return Ok(()); };
    let admin = root.join(dir);
    if admin.join("commondir").is_file() {
        db.prepare("INSERT INTO flywheel_worktrees(run_id,git_dir) VALUES(?1,?2)")?
            .bind_text(1,run_id)?.bind_text(2,&admin.to_string_lossy())?.exec_done()?;
    }
    Ok(())
}

fn retired_checkout(root: &Path, admin: Option<String>) -> Result<bool, String> {
    let gone = |p: &Path| p.symlink_metadata().is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound);
    let legacy = || root.strip_prefix("/Volumes/extension/playground").is_ok_and(|rel| {
        rel.components().count() == 2 && root.parent().is_some_and(Path::is_dir)
            && root.file_name().and_then(|n| n.to_str())
                .and_then(|n| n.rsplit_once('-')).is_some_and(|(_,date)| date.len()==8 && date.bytes().all(|b| b.is_ascii_digit()))
    });
    let retired = admin.map_or_else(legacy, |dir| {
        let path = Path::new(&dir);
        gone(path) && path.parent().and_then(Path::parent).is_some_and(|common| common.join("HEAD").is_file())
    });
    let fact = (gone(root), retired);
    Ok(appsdk_table_engine::decide(REPLAY_DISPOSITION, appsdk_table_engine::Mode::Unique,
        |r| r.0 == fact, |r| Ok(r.1))?[0])
}

// @table:decisions object=ReplayDisposition module=flywheel
const REPLAY_DISPOSITION: &[((bool, bool), bool)] = &[
    ((false, false), false), ((false, true), false),
    ((true, false), false), ((true, true), true),
];

fn archive_retired(db: &Db, only: Option<&str>) -> Result<(), String> {
    let rows = db.prepare("SELECT e.run_id,e.repo_root,w.git_dir FROM episodes e LEFT JOIN flywheel_worktrees w USING(run_id)
        WHERE w.archived_at_ms IS NULL AND ((?1 IS NULL AND e.flywheel_queued=1) OR e.run_id=?1)")?;
    rows.bind_opt_text(1,only)?;
    let mut retired = Vec::new();
    while rows.step()? == SQLITE_ROW {
        let archive = retired_checkout(Path::new(&rows.col_text(1)), rows.col_opt_text(2))?;
        retired.extend(archive.then(|| rows.col_text(0)));
    }
    drop(rows);
    for id in retired {
        db.with_tx(|| {
            db.prepare("INSERT INTO flywheel_worktrees(run_id,archived_at_ms) VALUES(?1,?2) ON CONFLICT(run_id) DO UPDATE SET archived_at_ms=excluded.archived_at_ms WHERE archived_at_ms IS NULL")?
                .bind_text(1,&id)?.bind_i64(2,now_ms())?.exec_done()?;
            db.prepare("UPDATE episodes SET flywheel_queued=0 WHERE run_id=?1")?.bind_text(1,&id)?.exec_done()?;
            db.prepare("DELETE FROM flywheel_replay_failures WHERE run_id=?1")?.bind_text(1,&id)?.exec_done()?;
            retire_step_snapshots(db, &id)
        })?;
    }
    Ok(())
}

fn replay_batch(db: &Db, trigger: &ReplayRule) -> Result<(usize, Vec<String>), String> {
    archive_retired(db, None)?;
    let st = db.prepare(&format!("{REPLAY_QUEUE} ORDER BY e.run_id"))?;
    let mut total = 0;
    let mut ids = Vec::new();
    while st.step()? == SQLITE_ROW {
        total += 1;
        if matches!(trigger.op, ReplayOp::RetryPending) || st.col_i64(1) != 0 { ids.push(st.col_text(0)); }
    }
    Ok((total, ids))
}

/// Same-verifier replay proposals, not compiler truth or independent verification.
/// Incomplete replay evidence fails before any labels for that episode are written.
fn run_flywheel_label_outcome(
    db: &Db,
    run_ids: Vec<String>,
    force_train_bucket: bool,
) -> Result<LabelOutcome, String> {
    let mut out = LabelOutcome { labeled_episodes: 0, labeled_groups: 0, skipped_mutated: 0, failures: Vec::new() };
    for run_id in run_ids {
        match label_receipted_episode(db, &run_id, force_train_bucket) {
            Ok(labeled) => {
                out.labeled_episodes += labeled.labeled_episodes;
                out.labeled_groups += labeled.labeled_groups;
                out.failures.extend(labeled.failures);
            }
            Err(error) => {
                db.with_tx(|| {
                    let save = db.prepare("INSERT INTO flywheel_replay_failures (run_id, checked_at_ms, error, recovery_condition, status)
                        VALUES (?1, ?2, ?3, ?4, 'pending_evidence') ON CONFLICT(run_id) DO UPDATE SET
                        checked_at_ms = excluded.checked_at_ms, error = excluded.error, recovery_condition = excluded.recovery_condition, status = excluded.status")?;
                    save.bind_text(1, &run_id)?.bind_i64(2, now_ms())?.bind_text(3, &error)?.bind_text(4, REPLAY_RECOVERY)?.exec_done()?;
                    let queue = db.prepare("UPDATE episodes SET flywheel_queued = 1 WHERE run_id = ?1")?;
                    queue.bind_text(1, &run_id)?.exec_done()?;
                    Ok(())
                })?;
                out.failures.push(error);
            }
        }
    }
    Ok(out)
}

fn verify_replay_coverage(
    repo_root: &Path,
    lang: Lang,
    run_id: &str,
    coverage: &BTreeMap<String, (String, BTreeMap<String, String>)>,
) -> Result<(), String> {
    for (scope, expected) in coverage.values() {
        let actual = observe_rg_scope(repo_root, scope, lang)
            .map_err(|e| format!("LABEL_EVIDENCE_READ_FAILED run={run_id} scope={scope}: {e}"))?;
        if actual.keys().ne(expected.keys()) {
            return Err(format!("LABEL_EVIDENCE_SCOPE_CHANGED run={run_id} scope={scope}"));
        }
        if &actual != expected {
            return Err(format!("LABEL_EVIDENCE_VERSION_CHANGED run={run_id} scope={scope}"));
        }
    }
    Ok(())
}

fn label_receipted_episode(
    db: &Db,
    run_id: &str,
    force_train_bucket: bool,
) -> Result<LabelOutcome, String> {
    let mut episodes_to_label = Vec::new();
    {
        let st = db.prepare("SELECT run_id, repo_id, repo_root, query_kind, target_symbol, language_filter, authorized_scopes, result_mode, anchor_file, anchor_line, anchor_col, max_depth
             FROM episodes WHERE run_id = ?1")?;
        st.bind_text(1, run_id)?;
        while st.step()? == SQLITE_ROW {
            episodes_to_label.push((
                st.col_text(0),
                st.col_text(1),
                st.col_text(2),
                st.col_text(3),
                st.col_text(4),
                st.col_text(5),
                st.col_text(6),
                st.col_text(7),
                st.col_opt_text(8),
                st.col_opt_i64(9).map(|v| v as usize),
                st.col_opt_i64(10).map(|v| v as usize),
                st.col_i64(11),
            ));
        }
    }

    let mut labeled_episodes = 0usize;
    let mut labeled_groups = 0usize;

    for (run_id, repo_id, repo_root_s, qk_s, sym, lang_s, scopes_json, mode_s, anchor_f, anchor_l, anchor_c, max_depth) in &episodes_to_label {
        let repo_root = PathBuf::from(repo_root_s);
        if !repo_root.is_dir() {
            return Err(format!("LABEL_EVIDENCE_SEARCH_FAILED run={run_id}: repository missing"));
        }

        let lang = Lang::from_alias(lang_s).ok_or_else(|| format!("LABEL_EVIDENCE_LANGUAGE_INVALID run={run_id}"))?;
        let cpp_calls = lang == Lang::Cpp && qk_s == QueryKind::Calls.as_str();
        // Original discovery coverage and versions are authoritative for this run.
        // Keep the exact checked bytes in memory; the verifier never re-reads source.
        let mut versions = BTreeMap::<String, String>::new();
        let mut discoveries = BTreeMap::new();
        let mut coverage = BTreeMap::new();
        let mut cpp_batches = BTreeMap::new();
        {
            use nn_native::policy::Action;
            let mismatch = || format!("LABEL_EVIDENCE_ACTION_MISMATCH run={run_id}");
            let mut pending = BTreeMap::new();
            let selected = db.prepare(
                "SELECT step_idx, op, target_arg, receipt_id, gate_refused FROM decision_steps
                 WHERE run_id=?1 AND is_selected=1 ORDER BY step_idx",
            )?;
            selected.bind_text(1, run_id)?;
            let mut stopped = false;
            while selected.step()? == SQLITE_ROW {
                let op = selected.col_text(1);
                if stopped || selected.col_opt_text(4).is_some() {
                    return Err(mismatch());
                }
                stopped = AtomicOp::from_str(&op).ok_or_else(mismatch)?.is_terminal();
                match (stopped, selected.col_opt_text(3)) {
                    (true, None) if !pending.contains_key(&selected.col_i64(0)) => (),
                    (false, Some(id)) => {
                        if pending.insert(selected.col_i64(0), (id, op, selected.col_text(2))).is_some() {
                            return Err(mismatch());
                        }
                    }
                    _ => return Err(mismatch()),
                }
            }
            let st = db.prepare(
                "SELECT op, target_arg, file_blake3, truncated, exit_code, raw_payload, receipt_id, step_idx FROM receipts WHERE run_id = ?1 ORDER BY step_idx",
            )?;
            st.bind_text(1, run_id)?;
            while st.step()? == SQLITE_ROW {
                let op = st.col_text(0);
                let target = st.col_text(1);
                let (id, chosen, arg) = pending.remove(&st.col_i64(7)).ok_or_else(mismatch)?;
                let decision = Action { op: &chosen, target: &arg };
                if id != st.col_text(6) || decision != (Action { op: &op, target: &target }) {
                    return Err(mismatch());
                }
                let arg = parse_json(&target).map_err(|_| format!("LABEL_EVIDENCE_INVALID_RECEIPT run={run_id}"))?;
                let raw_payload = st.col_text(5);
                let payload = parse_json(&raw_payload).map_err(|_| format!("LABEL_EVIDENCE_INVALID_RECEIPT run={run_id}"))?;
                let mut observed = Vec::new();
                if let Some(version) = payload.field_str("anchorVersion") {
                    let file = anchor_f.as_ref().ok_or_else(|| format!("LABEL_EVIDENCE_VERSION_MISSING run={run_id}"))?;
                    observed.push((file.clone(), version.to_owned()));
                }
                if let Some(version) = st.col_opt_text(2) {
                    let file = arg.field_str("file").ok_or_else(|| format!("LABEL_EVIDENCE_VERSION_MISSING run={run_id}"))?;
                    observed.push((file.to_string(), version));
                }
                if op.starts_with("RG_") && op != "RG_CONFIG" {
                    if cpp_calls {
                        let gaps = payload.field("scopeGaps").and_then(|value| value.as_arr())
                            .ok_or_else(|| format!("LABEL_EVIDENCE_CPP_CALL_DISCOVERY_MISSING run={run_id}"))?;
                        if !gaps.is_empty() {
                            return Err(format!("LABEL_EVIDENCE_CPP_CALL_DISCOVERY_INCOMPLETE run={run_id}"));
                        }
                    }
                    if st.col_i64(3) != 0 || payload.field_bool("payloadTruncated") == Some(true) {
                        return Err(format!("LABEL_EVIDENCE_TRUNCATED run={run_id}"));
                    }
                    if ![0, 1].contains(&st.col_i64(4)) {
                        return Err(format!("LABEL_EVIDENCE_SEARCH_FAILED run={run_id} exit={}", st.col_i64(4)));
                    }
                    let file_versions = payload.field("fileVersions").and_then(|v| v.as_arr())
                        .ok_or_else(|| format!("LABEL_EVIDENCE_VERSION_MISSING run={run_id}"))?;
                    let scope = arg.field_str("scope").ok_or_else(|| format!("LABEL_EVIDENCE_SCOPE_MISSING run={run_id}"))?;
                    let scope_key = rg_scope_key(&repo_root, scope, lang)
                        .map_err(|e| format!("LABEL_EVIDENCE_READ_FAILED run={run_id} scope={scope}: {e}"))?;
                    if payload.field_i64("coverageVersion") != Some(1)
                        || payload.field_str("scopeKey") != Some(scope_key.as_str())
                    {
                        return Err(format!("LABEL_EVIDENCE_COVERAGE_MISSING run={run_id} scope={scope}"));
                    }
                    let mut scope_versions = BTreeMap::new();
                    for v in file_versions {
                        let file = v.field_str("file").ok_or_else(|| format!("LABEL_EVIDENCE_VERSION_MISSING run={run_id}"))?;
                        let version = v.field_str("version").filter(|s| !s.is_empty())
                            .ok_or_else(|| format!("LABEL_EVIDENCE_VERSION_MISSING run={run_id} file={file}"))?;
                        observed.push((file.to_string(), version.to_string()));
                        if scope_versions.insert(file.to_string(), version.to_string()).is_some() {
                            return Err(format!("LABEL_EVIDENCE_VERSION_CONFLICT run={run_id} file={file}"));
                        }
                    }
                    if let Some((_, prior)) = coverage.insert(scope_key.clone(), (scope.to_string(), scope_versions.clone())) {
                        if prior != scope_versions { return Err(format!("LABEL_EVIDENCE_SCOPE_CHANGED run={run_id} scope={scope}")); }
                    }
                    let hits = payload.field("hits").and_then(|v| v.as_arr())
                        .ok_or_else(|| format!("LABEL_EVIDENCE_SCOPE_MISSING run={run_id}"))?;
                    let mut coordinates = BTreeSet::new();
                    for hit in hits {
                        let file = hit.field_str("file").ok_or_else(|| format!("LABEL_EVIDENCE_SCOPE_MISSING run={run_id}"))?;
                        if !observed.iter().any(|(f, _)| f == file) {
                            return Err(format!("LABEL_EVIDENCE_VERSION_MISSING run={run_id} file={file}"));
                        }
                        let line = hit.field_i64("line").ok_or_else(|| format!("LABEL_EVIDENCE_SCOPE_MISSING run={run_id}"))?;
                        let col = hit.field_i64("col").ok_or_else(|| format!("LABEL_EVIDENCE_SCOPE_MISSING run={run_id}"))?;
                        coordinates.insert((file.to_string(), line as usize, col as usize));
                    }
                    if op == "RG_EXACT" {
                        let symbol = arg.field_str("symbol").ok_or_else(|| format!("LABEL_EVIDENCE_SCOPE_MISSING run={run_id}"))?;
                        let key = (scope_key, symbol.to_string());
                        if let Some(prior) = discoveries.insert(key, coordinates.clone()) {
                            if prior != coordinates { return Err(format!("LABEL_EVIDENCE_SCOPE_CHANGED run={run_id}")); }
                        }
                    }
                }
                if cpp_calls && op == AtomicOp::VerifyCallAt.as_str() {
                    let fields = parse_object_fields(&raw_payload)
                        .map_err(|_| format!("LABEL_EVIDENCE_INVALID_RECEIPT run={run_id}"))?;
                    let incomplete = || format!("LABEL_EVIDENCE_CPP_CALL_BATCH_MISSING run={run_id}");
                    let (wire, facts) = fields.get("cppCallEvidence").ok_or_else(incomplete)?;
                    let file = arg.field_str("file").ok_or_else(incomplete)?;
                    if facts.field("context").and_then(|value| value.as_obj()).is_none()
                        || cpp_batches.insert(file.to_owned(), (*wire).to_owned()).is_some() {
                        return Err(incomplete());
                    }
                }
                for (file, version) in observed {
                    if let Some(prior) = versions.insert(file.clone(), version.clone()) {
                        if prior != version { return Err(format!("LABEL_EVIDENCE_VERSION_CONFLICT run={run_id} file={file}")); }
                    }
                }
            }
            if !pending.is_empty() {
                return Err(mismatch());
            }
        }
        if cpp_calls && *max_depth != 1 {
            return Err(format!("LABEL_EVIDENCE_CPP_CALL_DEPTH_UNVERIFIED run={run_id}"));
        }
        let mut sources = BTreeMap::new();
        for (file, version) in &versions {
            let path = verify_confined_rel_path(&repo_root, file)
                .map_err(|e| format!("LABEL_EVIDENCE_READ_FAILED run={run_id} file={file}: {e}"))?;
            let bytes = fs::read(path).map_err(|e| format!("LABEL_EVIDENCE_READ_FAILED run={run_id} file={file}: {e}"))?;
            if sha256_hex(&bytes) != *version {
                return Err(format!("LABEL_EVIDENCE_VERSION_CHANGED run={run_id} file={file}"));
            }
            let source = String::from_utf8(bytes).map_err(|e| format!("LABEL_EVIDENCE_READ_FAILED run={run_id} file={file}: {e}"))?;
            sources.insert(file.clone(), source);
        }

        let qk = QueryKind::from_str(qk_s).ok_or_else(|| format!("LABEL_EVIDENCE_QUERY_INVALID run={run_id}"))?;
        let anchor_ast = anchor_f.as_ref().filter(|_| matches!(lang, Lang::Ts | Lang::Js))
            .and_then(|file| sources.get(file)).map(|src| PreparedSiteAst::new(src, lang));
        let mode_all = mode_s == "all";
        let scopes: Vec<String> = parse_json(scopes_json)
            .ok()
            .and_then(|v| {
                v.as_arr().map(|arr| {
                    arr.iter()
                        .map(|x| x.as_str().map(str::to_string))
                        .collect::<Option<Vec<_>>>()
                })
            })
            .flatten()
            .filter(|s: &Vec<String>| !s.is_empty())
            .ok_or_else(|| format!("LABEL_EVIDENCE_SCOPE_MISSING run={run_id}"))?;

        verify_replay_coverage(&repo_root, lang, run_id, &coverage)?;
        // 2. Bounded same-verifier replay; never turn partial observations into labels.
        let mut queue_scopes: Vec<(String, String)> = scopes.iter().map(|s| (s.clone(), sym.clone())).collect();
        let mut visited_scope_sym = BTreeSet::new();
        let mut verified_files = BTreeSet::new();
        let mut oracle_verified_matches = 0usize;
        let mut oracle_blocking_gaps = 0usize;

        while let Some((sc, cur_sym)) = queue_scopes.pop() {
            let scope_key = rg_scope_key(&repo_root, &sc, lang)
                .map_err(|e| format!("LABEL_EVIDENCE_READ_FAILED run={run_id} scope={sc}: {e}"))?;
            if !visited_scope_sym.insert((scope_key.clone(), cur_sym.clone())) {
                continue;
            }
            let (hits, truncated, exit_code, _) = run_rg_json(&repo_root, &sc, lang, RgMatchMode::LiteralWord, &cur_sym)
                .map_err(|e| format!("LABEL_EVIDENCE_SEARCH_FAILED run={run_id} scope={sc}: {e}"))?;
            if exit_code != 0 && exit_code != 1 {
                return Err(format!("LABEL_EVIDENCE_SEARCH_FAILED run={run_id} scope={sc} exit={exit_code}"));
            }
            if truncated {
                return Err(format!("LABEL_EVIDENCE_TRUNCATED run={run_id} scope={sc}"));
            }
            let expected = discoveries.get(&(scope_key, cur_sym.clone()))
                .ok_or_else(|| format!("LABEL_EVIDENCE_SCOPE_MISSING run={run_id} scope={sc}"))?;
            let actual: BTreeSet<_> = hits.iter().map(|h| (h.rel_path.clone(), h.line, h.col)).collect();
            if &actual != expected {
                return Err(format!("LABEL_EVIDENCE_SCOPE_CHANGED run={run_id} scope={sc}"));
            }
            if cpp_calls {
                let mut by_file = BTreeMap::<String, Vec<(usize, usize)>>::new();
                for hit in &hits {
                    by_file.entry(hit.rel_path.clone()).or_default().push((hit.line, hit.col));
                }
                for (file, mut sites) in by_file {
                    sites.sort_unstable();
                    let original = cpp_batches.get(&file)
                        .ok_or_else(|| format!("LABEL_EVIDENCE_CPP_CALL_BATCH_MISSING run={run_id} file={file}"))?;
                    let source = sources.get(&file)
                        .ok_or_else(|| format!("LABEL_EVIDENCE_VERSION_MISSING run={run_id} file={file}"))?;
                    let foreign = anchor_f.as_deref().is_some_and(|anchor| anchor != file);
                    let replay = verify_cpp_call_batch(source, &cur_sym, &sites, *anchor_l, *anchor_c, foreign);
                    if &replay.evidence != original {
                        return Err(format!("LABEL_EVIDENCE_CPP_CALL_CONTEXT_CHANGED run={run_id} file={file}"));
                    }
                    for (line, col, site) in replay.sites {
                        if let Some(code) = site.gap_code {
                            return Err(format!("LABEL_EVIDENCE_CPP_CALL_UNVERIFIED run={run_id} file={file}:{line}:{col} {code}"));
                        }
                        oracle_verified_matches += usize::from(site.fact_state == "verified_match");
                    }
                }
                continue;
            }
            // The live verifier skips a dependency hop when discovery already
            // found this symbol in that file. Reuse only exact, replayed hits.
            verified_files.extend(hits.iter().map(|h| (h.rel_path.clone(), cur_sym.clone())));
            for h in hits {
                let src = sources.get(&h.rel_path)
                    .ok_or_else(|| format!("LABEL_EVIDENCE_VERSION_MISSING run={run_id} file={}", h.rel_path))?;
                if src.lines().nth(h.line.saturating_sub(1)).map(|s| s.trim_end_matches('\r')) != Some(h.snippet.as_str()) {
                    return Err(format!("LABEL_EVIDENCE_VERSION_CHANGED run={run_id} file={}", h.rel_path));
                }
                let fl = {
                    let dl = Lang::detect_from_path(&h.rel_path);
                    if dl == Lang::ConfigOrOther { lang } else { dl }
                };
                if qk == QueryKind::Calls && lang.cpp_call_conflicts(fl) {
                    return Err(format!("LABEL_EVIDENCE_CALL_FILE_LANGUAGE_CONFLICT run={run_id} file={}", h.rel_path));
                }
                let ans = verify_site_ast(
                    &repo_root,
                    &h.rel_path,
                    src,
                    fl,
                    qk,
                    AtomicOp::VerifyRefAt,
                    &cur_sym,
                    h.line,
                    h.col,
                    anchor_f.as_deref(),
                    anchor_l.filter(|_| &cur_sym == sym),
                    *anchor_c,
                    anchor_ast.as_ref(),
                );
                if ans.fact_state == "verified_match" {
                    oracle_verified_matches += 1;
                } else if ans.fact_state == "blocking_gap" {
                    oracle_blocking_gaps += 1;
                }
                for dep in ans.resolved_dep_files {
                    if verified_files.contains(&(dep.clone(), cur_sym.clone())) {
                        let key = rg_scope_key(&repo_root, &dep, lang)?;
                        if !discoveries.contains_key(&(key, cur_sym.clone())) {
                            continue;
                        }
                    }
                    queue_scopes.push((dep, cur_sym.clone()));
                }
            }
        }

        if discoveries.keys().any(|key| !visited_scope_sym.contains(key)) {
            return Err(format!("LABEL_EVIDENCE_SCOPE_CHANGED run={run_id}: original discovery scope not replayed"));
        }
        verify_replay_coverage(&repo_root, lang, run_id, &coverage)?;
        // Catch edits during discovery, including edits after the initial version check.
        for (file, version) in &versions {
            let bytes = fs::read(verify_confined_rel_path(&repo_root, file)?)
                .map_err(|e| format!("LABEL_EVIDENCE_READ_FAILED run={run_id} file={file}: {e}"))?;
            if sha256_hex(&bytes) != *version {
                return Err(format!("LABEL_EVIDENCE_VERSION_CHANGED run={run_id} file={file}"));
            }
        }

        let family = if force_train_bucket { None } else {
            Some(training_source(&repo_root, repo_id, &versions, &coverage)
                .map_err(|e| format!("{e} run={run_id}"))?)
        };
        let bucket = deterministic_partition_bucket(family.as_deref().unwrap_or(repo_id), force_train_bucket);
        let source = label_source(force_train_bucket);

        let accepted = db.with_tx(|| {
            let prior = db.prepare("SELECT 1 FROM decision_steps WHERE run_id=?1 AND oracle_allowed IS NOT NULL
                AND (oracle_source IS NOT ?2 OR partition_bucket IS NOT ?3) LIMIT 1")?;
            prior.bind_text(1, run_id)?.bind_text(2, source)?.bind_text(3, bucket)?;
            if prior.step()? == SQLITE_ROW {
                return Ok(false);
            }
            if let Some(id) = &family {
                let existing = db.prepare("SELECT source_id FROM flywheel_sources WHERE run_id=?1")?;
                existing.bind_text(1, run_id)?;
                if existing.step()? == SQLITE_ROW {
                    if existing.col_text(0) != *id { return Ok(false); }
                } else {
                    let save = db.prepare("INSERT INTO flywheel_sources(run_id,source_id) VALUES(?1,?2)")?;
                    save.bind_text(1, run_id)?.bind_text(2, id)?.exec_done()?;
                }
            }
            let terminal = db.prepare("SELECT d.step_idx,d.cand_idx,d.candidate_ref,d.features_blob,e.max_steps,e.model_blake3
                FROM episodes e JOIN decision_steps d USING(run_id)
                WHERE e.run_id=?1 AND e.flywheel_queued=0 AND e.status IN ('achieved','not_found')
                AND d.is_selected=1 AND d.op IN ('STOP_ACHIEVED','STOP_NOT_FOUND')
                AND NOT EXISTS (SELECT 1 FROM decision_steps x WHERE x.run_id=d.run_id
                    AND x.step_idx=d.step_idx AND x.is_selected=0)")?;
            terminal.bind_text(1, run_id)?;
            if terminal.step()? == SQLITE_ROW {
                let (origin, path) = crate::policy_file(None)?;
                let model = crate::read_policy(origin, &path)?;
                if model.digest != terminal.col_text(5) { return Err(format!("LABEL_TERMINAL_MODEL_CHANGED run={run_id}")); }
                let ep = crate::rg_exec::EpisodeMeta {
                    run_id:run_id.clone(), repo_id:repo_id.clone(), repo_root:repo_root.clone(), query_kind:qk,
                    target_symbol:sym.clone(), lang, authorized_scopes:scopes.clone(), result_mode_all:mode_all,
                    anchor_file:anchor_f.clone(), anchor_line:*anchor_l, anchor_col:*anchor_c,
                    max_depth:*max_depth as usize, max_steps:terminal.col_i64(4) as usize,
                    steps_executed:terminal.col_i64(0) as usize,
                };
                let q = crate::code_chips::Query {db, model:&model, ep, replay:Default::default()};
                crate::code_chips::restore_terminal(&q, terminal.col_i64(1) as usize, &terminal.col_text(2), &terminal.col_blob(3))?;
            }
            drop(terminal);
            // 3. Load all decision_steps for `run_id` grouped by `step_idx` and compute counterfactual A*(s_t)
            let mut by_step: BTreeMap<i64, Vec<(i64, String, String, Option<String>, [f64; 64])>> = BTreeMap::new();
            {
                let st = db.prepare(
                    "SELECT step_idx, cand_idx, op, target_arg, gate_refused, features_blob
                     FROM decision_steps WHERE run_id = ?1 ORDER BY step_idx ASC, cand_idx ASC",
                )?;
                st.bind_text(1, run_id)?;
                while st.step()? == SQLITE_ROW {
                    let s_idx = st.col_i64(0);
                    let c_idx = st.col_i64(1);
                    let op_s = st.col_text(2);
                    let targ = st.col_text(3);
                    let gate_ref = st.col_opt_text(4);
                    let blob = st.col_blob(5);
                    if let Ok(feat) = blob_to_features(&blob) {
                        by_step.entry(s_idx).or_default().push((c_idx, op_s, targ, gate_ref, feat));
                    }
                }
            }

            for (_s_idx, cands) in &by_step {
                if cands.len() < 2 {
                    continue;
                }
                let f0 = &cands[0].4;
                let has_full_rg = f0[Feature::HasFullExactRg.slot()] > 0.5;
                let rg_trunc = f0[Feature::LatestRgTruncated.slot()] > 0.5;
                let has_unverified = f0[Feature::PendingUnverified.slot()] > 1e-6;
                let has_verified_match = f0[Feature::VerifiedMatches.slot()] > 1e-6;
                let has_pending_hops = f0[Feature::PendingDepHops.slot()] > 1e-6;
                let has_blocking_gap = f0[Feature::BlockingGaps.slot()] > 1e-6;

                let has_rg_exact = cands.iter().any(|c| c.1 == "RG_EXACT");
                let has_rg_decl = cands.iter().any(|c| c.1 == "RG_DECL_PATTERN");
                let has_hop_rg = cands.iter().any(|c| {
                    (c.1 == "RG_EXACT" || c.1 == "RG_IMPORT_EXPORT" || c.1 == "RG_CALLSITE")
                        && c.4[Feature::MatchesPendingDep.slot()] > 0.5
                });
                let is_verify = |op: &str| {
                    if cpp_calls { op == AtomicOp::VerifyCallAt.as_str() } else { op.starts_with("VERIFY_") }
                };
                let has_verify_op = cands.iter().any(|c| is_verify(&c.1));

                for (c_idx, op_s, _targ, gate_ref, feat) in cands {
                    let allowed = if gate_ref.is_some() {
                        false
                    } else if !mode_all && has_verified_match && !has_blocking_gap {
                        op_s == "STOP_ACHIEVED"
                    } else if !has_full_rg && has_rg_exact {
                        op_s == "RG_EXACT"
                    } else if rg_trunc && has_rg_decl {
                        op_s == "RG_DECL_PATTERN"
                    } else if has_verify_op && has_unverified {
                        is_verify(op_s)
                    } else if has_pending_hops && has_hop_rg {
                        (op_s == "RG_EXACT" || op_s == "RG_IMPORT_EXPORT" || op_s == "RG_CALLSITE")
                            && feat[Feature::MatchesPendingDep.slot()] > 0.5
                    } else if has_full_rg && !has_unverified && !has_pending_hops {
                        if has_blocking_gap || oracle_blocking_gaps > 0 {
                            op_s == "STOP_INCOMPLETE"
                        } else if has_verified_match || oracle_verified_matches > 0 {
                            op_s == "STOP_ACHIEVED"
                        } else {
                            op_s == "STOP_NOT_FOUND"
                        }
                    } else {
                        op_s.starts_with("RG_") && op_s != "RG_CONFIG" || is_verify(op_s)
                    };

                    let up = db.prepare(
                        "UPDATE decision_steps
                         SET oracle_allowed = ?1, oracle_source = ?6, partition_bucket = ?2
                         WHERE run_id = ?3 AND step_idx = ?4 AND cand_idx = ?5",
                    )?;
                    up.bind_i64(1, if allowed { 1 } else { 0 })?
                        .bind_text(2, bucket)?
                        .bind_text(3, run_id)?
                        .bind_i64(4, *_s_idx)?
                        .bind_i64(5, *c_idx)?
                        .bind_text(6, source)?
                        .exec_done()?;
                }
                labeled_groups += 1;
            }

            let done_ep = db.prepare("UPDATE episodes SET flywheel_queued = 0 WHERE run_id = ?1")?;
            done_ep.bind_text(1, run_id)?.exec_done()?;
            let clear = db.prepare("DELETE FROM flywheel_replay_failures WHERE run_id = ?1")?;
            clear.bind_text(1, run_id)?.exec_done()?;
            retire_step_snapshots(db, run_id)?;
            Ok(true)
        })?;
        if !accepted {
            // Reject relabeling without turning the original episode into a
            // replay failure or changing its queue state.
            return Ok(LabelOutcome {
                labeled_episodes: 0, labeled_groups: 0, skipped_mutated: 0,
                failures: vec![format!("PARTITION_SOURCE_MISMATCH run={run_id}")],
            });
        }
        labeled_episodes += 1;
    }

    Ok(LabelOutcome {
        labeled_episodes,
        labeled_groups,
        skipped_mutated: 0,
        failures: Vec::new(),
    })
}

pub fn run_flywheel_label(
    db: &Db,
    only_run_id: Option<&str>,
    force_train_bucket: bool,
) -> Result<String, String> {
    let ids = if let Some(id) = only_run_id {
        archive_retired(db, Some(id))?;
        let st = db.prepare("SELECT archived_at_ms IS NULL FROM episodes LEFT JOIN flywheel_worktrees USING(run_id) WHERE run_id = ?1")?;
        st.bind_text(1, id)?;
        if st.step()? != SQLITE_ROW { return Err("LABEL_EVIDENCE_RUN_NOT_FOUND".into()); }
        (st.col_i64(0) != 0).then(|| id.to_owned()).into_iter().collect()
    } else {
        replay_batch(db, &REPLAY_RULES[ReplayTrigger::Manual as usize])?.1
    };
    let out = run_flywheel_label_outcome(db, ids, force_train_bucket)?;
    if !out.failures.is_empty() { return Err(out.failures.join("; ")); }
    Ok(format!(
        "{{\"schema\":\"nnanything.nn-code.flywheel-label.v1\",\"status\":\"ok\",\"supervisionSource\":{},\"independentEvidence\":false,\"labeledEpisodes\":{},\"labeledGroups\":{},\"skippedSourceMutated\":{}}}",
        escape_json_str(label_source(force_train_bucket)),
        out.labeled_episodes, out.labeled_groups, out.skipped_mutated
    ))
}

// Earlier natural labels have no attested common source. Keep original rows
// without deriving a new partition from potentially changed live repositories.
fn partition_query(sql: &str) -> String {
    format!("WITH labeled AS (
        SELECT s.source_id, d.* FROM decision_steps d LEFT JOIN flywheel_sources s USING(run_id)
        WHERE d.oracle_allowed IS NOT NULL
    ), conflicts AS (
        SELECT source_id FROM labeled WHERE oracle_source = '{NATURAL}' AND source_id IS NOT NULL
        GROUP BY source_id HAVING COUNT(DISTINCT partition_bucket)>1
    ), eligible AS (
        SELECT * FROM labeled WHERE oracle_source=?1
        AND ((oracle_source='{DIAGNOSTIC}' AND partition_bucket='train')
             OR (oracle_source='{NATURAL}' AND source_id IS NOT NULL AND source_id NOT IN (SELECT source_id FROM conflicts)))
    ) {sql}")
}

fn load_db_groups_by_bucket(db: &Db, bucket: &str, weight: f64, diagnostic: bool) -> Result<Vec<TrainGroup>, String> {
    let mut raw_groups: BTreeMap<(String, i64), Vec<TrainCandidate>> = BTreeMap::new();
    let st = db.prepare(&partition_query(
        "SELECT run_id, step_idx, candidate_ref, features_blob, oracle_allowed
         FROM eligible WHERE partition_bucket = ?2
         ORDER BY run_id ASC, step_idx ASC, cand_idx ASC",
    ))?;
    st.bind_text(1, label_source(diagnostic))?.bind_text(2, bucket)?;
    while st.step()? == SQLITE_ROW {
        let rid = st.col_text(0);
        let s_idx = st.col_i64(1);
        let cref = st.col_text(2);
        let blob = st.col_blob(3);
        let allowed = st.col_i64(4) == 1;
        if let Ok(features) = blob_to_features(&blob) {
            raw_groups.entry((rid, s_idx)).or_default().push(TrainCandidate {
                candidate_ref: cref,
                features,
                allowed,
            });
        }
    }

    let mut out = Vec::new();
    for ((rid, s_idx), cands) in raw_groups {
        if cands.len() >= 2 && cands.iter().any(|c| c.allowed) && cands.iter().any(|c| !c.allowed) {
            out.push(TrainGroup {
                group_ref: format!("{rid}:step-{s_idx}"),
                candidates: cands,
                weight,
            });
        }
    }
    Ok(out)
}

fn count_regressions(base: &Model, cand: &Model, groups: &[TrainGroup]) -> usize {
    let mut regressed = 0usize;
    for g in groups {
        if g.candidates.len() < 2 {
            continue;
        }
        let best_of = |m: &Model| -> usize {
            let mut b = 0usize;
            let mut bs = forward_mlp64(m, &g.candidates[0].features);
            for (i, c) in g.candidates.iter().enumerate().skip(1) {
                let s = forward_mlp64(m, &c.features);
                if s > bs {
                    bs = s;
                    b = i;
                }
            }
            b
        };
        let b_before = best_of(base);
        let b_after = best_of(cand);
        if g.candidates[b_before].allowed && !g.candidates[b_after].allowed {
            regressed += 1;
        }
    }
    regressed
}

pub struct TrainCycleResult {
    pub status: String,
    pub db_train_groups: usize,
    pub db_dev_groups: usize,
    pub db_ver_groups: usize,
    pub anchor_groups: usize,
    pub epochs_run: usize,
    pub initial_loss: Option<f64>,
    pub final_loss: Option<f64>,
    pub new_train_acc: Option<f64>,
    pub reg_anchor: usize,
    pub reg_dev: usize,
    pub reg_ver: usize,
    pub gate_passed: bool,
    pub promoted: bool,
    pub active_digest: String,
    pub json: String,
}

#[derive(Clone, Copy)]
enum AdoptionFact {
    TrainingFit,
    OldCapabilities,
    IndependentEvidence,
    RuntimeCompatibility,
    ConflictFree,
    IndependentImprovement,
}

struct AdoptionRule {
    fact: AdoptionFact,
    op: &'static str,
    escalation: &'static str,
}

// One row is one required condition from model-evolution §4, keyed by fact.
// Candidate -> evaluate all conditions -> held or ready -> optional local promotion.
// @table:decisions object=FlywheelCandidate module=nn-code-adoption
const ADOPTION_RULES: &[AdoptionRule] = &[
    AdoptionRule { fact: AdoptionFact::TrainingFit, op: "HELD_REGRESSION_OR_LOSS", escalation: "TRAINING_OR_REGRESSION_GATE_FAILED" },
    AdoptionRule { fact: AdoptionFact::OldCapabilities, op: "HELD_INSUFFICIENT_EVIDENCE", escalation: "REQUIRED_OLD_CAPABILITIES_UNASSESSED" },
    AdoptionRule { fact: AdoptionFact::IndependentEvidence, op: "HELD_INSUFFICIENT_EVIDENCE", escalation: "INDEPENDENT_EVIDENCE_INCOMPLETE" },
    AdoptionRule { fact: AdoptionFact::RuntimeCompatibility, op: "HELD_INSUFFICIENT_EVIDENCE", escalation: "RUNTIME_COMPATIBILITY_UNASSESSED" },
    AdoptionRule { fact: AdoptionFact::ConflictFree, op: "HELD_INSUFFICIENT_EVIDENCE", escalation: "CONFLICTS_UNASSESSED" },
    AdoptionRule { fact: AdoptionFact::IndependentImprovement, op: "HELD_NO_IMPROVEMENT", escalation: "INDEPENDENT_IMPROVEMENT_UNASSESSED" },
];

fn assess_adoption(facts: &[bool; 6]) -> (&'static str, Vec<&'static str>) {
    let failed: Vec<_> = ADOPTION_RULES.iter().filter(|r| !facts[r.fact as usize]).collect();
    (
        failed.first().map(|r| r.op).unwrap_or("READY_FOR_ADOPTION"),
        failed.iter().map(|r| r.escalation).collect(),
    )
}

// Resolve existing ancestors as we walk, so symlink/.. has filesystem semantics.
// Missing leaves are allowed: candidate and companion package paths may be new.
fn output_target_path(path: &Path) -> Result<PathBuf, String> {
    use std::path::Component;
    let absolute = if path.is_absolute() { path.to_path_buf() } else {
        env::current_dir().map_err(|e| format!("resolve output cwd: {e}"))?.join(path)
    };
    let mut resolved = PathBuf::new();
    for component in absolute.components() {
        match component {
            Component::CurDir => continue,
            Component::ParentDir => { resolved.pop(); }
            other => {
                resolved.push(other.as_os_str());
                match fs::symlink_metadata(&resolved) {
                    Ok(_) => resolved = fs::canonicalize(&resolved)
                        .map_err(|e| format!("resolve output {}: {e}", resolved.display()))?,
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => {},
                    Err(e) => return Err(format!("inspect output {}: {e}", resolved.display())),
                }
            }
        }
    }
    Ok(resolved)
}

fn same_output_target(a: &Path, b: &Path) -> Result<bool, String> {
    if output_target_path(a)? == output_target_path(b)? { return Ok(true); }
    // Canonical names do not identify hard links. Treat an existing inode alias
    // as the same protected asset even though rename would unlink just one name.
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if let (Ok(a), Ok(b)) = (fs::metadata(a), fs::metadata(b)) {
            return Ok(a.dev() == b.dev() && a.ino() == b.ino());
        }
    }
    Ok(false)
}

fn validate_candidate_outputs(
    db_path: &Path,
    diagnostic: bool,
    base: &Path,
    candidate: &Path,
    package: Option<&Path>,
    promotion: Option<&Path>,
) -> Result<(), String> {
    // One protected role -> its authoritative model path. Packages are derived
    // here, so train and periodic tick use the same protection boundary.
    let active = crate::resolve_model_path(None)?;
    let global = crate::default_global_model_path();
    let mut protected = Vec::new();
    let other_local = candidate_model_path_for(db_path, !diagnostic);
    let other_global = candidate_model_path_for(&crate::default_global_db_path(), !diagnostic);
    for model in [Some(base), Some(global.as_path()), Some(active.as_path()), promotion,
                  Some(other_local.as_path()), Some(other_global.as_path())]
        .into_iter().flatten()
    {
        protected.push(model.to_path_buf());
        protected.push(model.with_extension("package.json"));
        protected.push(output_target_path(model)?.with_extension("package.json"));
    }
    let outputs: Vec<_> = [Some(candidate), package].into_iter().flatten().collect();
    for output in &outputs {
        for target in &protected {
            if same_output_target(output, target)? {
                return Err(format!("CANDIDATE_OUTPUT_CONFLICT: {} aliases protected asset {}",
                    output.display(), target.display()));
            }
        }
    }
    if let Some(package) = package {
        if same_output_target(candidate, package)? {
            return Err("CANDIDATE_OUTPUT_CONFLICT: model and package outputs alias".to_string());
        }
    }
    Ok(())
}

pub fn run_flywheel_train_outcome(
    db: &Db,
    db_path: &Path,
    base_model_path: &Path,
    candidate_out_nnbin: &Path,
    candidate_out_pkg: Option<&Path>,
    promote_to_path: Option<&Path>,
    diagnostic: bool,
) -> Result<TrainCycleResult, String> {
    validate_candidate_outputs(db_path, diagnostic, base_model_path, candidate_out_nnbin, candidate_out_pkg, promote_to_path)?;
    let base_model = load_nnbin(base_model_path)?;
    let (db_train, db_dev, db_ver) = db.with_tx(|| Ok((
        load_db_groups_by_bucket(db, "train", 2.5, diagnostic)?,
        load_db_groups_by_bucket(db, "dev", 1.0, diagnostic)?,
        load_db_groups_by_bucket(db, "verification", 1.0, diagnostic)?,
    )))?;

    if db_train.is_empty() {
        let j = format!(
            "{{\"schema\":\"nnanything.nn-code.flywheel-train.v1\",\"status\":\"NO_ELIGIBLE_TRAIN_GROUPS\",\"diagnostic\":{diagnostic},\"baseModel\":{},\"trainGroups\":0,\"promoted\":false,\"independentEvidence\":false}}",
            escape_json_str(&base_model_path.to_string_lossy())
        );
        return Ok(TrainCycleResult {
            status: "NO_ELIGIBLE_TRAIN_GROUPS".to_string(),
            db_train_groups: 0,
            db_dev_groups: db_dev.len(),
            db_ver_groups: db_ver.len(),
            anchor_groups: 0,
            epochs_run: 0,
            initial_loss: None,
            final_loss: None,
            new_train_acc: None,
            reg_anchor: 0,
            reg_dev: 0,
            reg_ver: 0,
            gate_passed: false,
            promoted: false,
            active_digest: base_model.digest.clone(),
            json: j,
        });
    }

    let anchor_groups = build_anchor_curriculum();
    let mut combined = Vec::with_capacity(anchor_groups.len() + db_train.len());
    combined.extend(anchor_groups.iter().cloned());
    combined.extend(db_train.iter().cloned());

    let next_ver = if base_model.version.ends_with("-flywheel") {
        base_model.version.clone()
    } else {
        format!("{}-flywheel", base_model.version)
    };
    let outcome = train_group_loss_inherited(
        &base_model,
        &combined,
        400,
        0.004,
        0.015,
        1e-5,
        &next_ver,
    )?;

    let anchor_reg = count_regressions(&base_model, &outcome.model, &anchor_groups);
    let dev_reg = count_regressions(&base_model, &outcome.model, &db_dev);
    let ver_reg = count_regressions(&base_model, &outcome.model, &db_ver);
    let new_train_eval = evaluate_groups(&outcome.model, &db_train);
    let total_reg = anchor_reg + dev_reg + ver_reg;
    // Bucketing same-verifier proposals does not create independent evidence.
    // Anchor groups were replayed in fitting; their zero regressions cover only that replay.
    // No independent evaluation/coverage/compatibility/conflict contract is connected here yet.
    let (status_str, adoption_blockers) = assess_adoption(&[
        total_reg == 0 && new_train_eval.accuracy >= 0.999 && outcome.final_loss <= 0.01,
        false, // Required old capabilities have not been independently evaluated.
        false, // No independent paired verification, including nonempty required coverage.
        false, // No independent real-entry compatibility assessment.
        false, // No independent conflict assessment.
        false, // Training fit is not a verified capability improvement.
    ]);
    let gate_passed = !diagnostic && adoption_blockers.is_empty();

    let saved_cand = save_nnbin_atomic(candidate_out_nnbin, &outcome.model)?;
    if let Some(pkg) = candidate_out_pkg {
        save_unified_package_json_atomic(pkg, &saved_cand)?;
    }

    let mut promoted = false;
    let mut active_digest = base_model.digest.clone();
    if gate_passed {
        if let Some(prom) = promote_to_path {
            let mut promoted_m = saved_cand.clone();
            promoted_m.adoption = "local_default".to_string();
            let saved_prom = save_nnbin_atomic(prom, &promoted_m)?;
            let prom_pkg = prom.with_extension("package.json");
            let _ = save_unified_package_json_atomic(&prom_pkg, &saved_prom);
            active_digest = saved_prom.digest;
            promoted = true;
        }
    }

    let json = format!(
        "{{\"schema\":\"nnanything.nn-code.flywheel-train.v1\",\"status\":{},\"diagnostic\":{diagnostic},\"baseModel\":{},\"candidateModel\":{},\"candidateAdoption\":\"not_applied\",\"dbTrainGroups\":{},\"dbDevGroups\":{},\"dbVerificationGroups\":{},\"anchorGroups\":{},\"epochsRun\":{},\"initialLoss\":{:.6},\"finalLoss\":{:.6},\"newTrainAccuracy\":{:.4},\"regressions\":{{\"anchor\":{anchor_reg},\"dev\":{dev_reg},\"verification\":{ver_reg}}},\"gatePassed\":{gate_passed},\"promoted\":{promoted},\"independentEvidence\":false,\"adoptionBlockers\":[{}]}}",
        escape_json_str(status_str),
        escape_json_str(&base_model_path.to_string_lossy()),
        escape_json_str(&candidate_out_nnbin.to_string_lossy()),
        db_train.len(),
        db_dev.len(),
        db_ver.len(),
        anchor_groups.len(),
        outcome.epochs_run,
        outcome.initial_loss,
        outcome.final_loss,
        new_train_eval.accuracy,
        adoption_blockers.iter().map(|s| escape_json_str(s)).collect::<Vec<_>>().join(","),
    );

    Ok(TrainCycleResult {
        status: status_str.to_string(),
        db_train_groups: db_train.len(),
        db_dev_groups: db_dev.len(),
        db_ver_groups: db_ver.len(),
        anchor_groups: anchor_groups.len(),
        epochs_run: outcome.epochs_run,
        initial_loss: Some(outcome.initial_loss),
        final_loss: Some(outcome.final_loss),
        new_train_acc: Some(new_train_eval.accuracy),
        reg_anchor: anchor_reg,
        reg_dev: dev_reg,
        reg_ver: ver_reg,
        gate_passed,
        promoted,
        active_digest,
        json,
    })
}

const FLYWHEEL_LOG_MAX_BYTES: u64 = 1_048_576;

fn append_flywheel_log_line(db_path: &Path, line_json: &str) {
    let log_path = flywheel_log_path_for(db_path);
    if fs::metadata(&log_path).map_or(false, |m| m.len() >= FLYWHEEL_LOG_MAX_BYTES) {
        let _ = fs::rename(&log_path, log_path.with_extension("log.1"));
    }
    if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(log_path) {
        let _ = writeln!(f, "{line_json}");
    }
}

// Reconstruct the original code_chips wire from the durable replay rows. Only
// exact bytes can retire; an unknown wire or extra evidence remains in place.
// Caller holds the write transaction, including the queue transition.
fn retire_step_snapshots(db: &Db, run: &str) -> Result<(), String> {
    let steps = db.prepare("SELECT DISTINCT d.step_idx FROM decision_steps d JOIN episodes e USING(run_id)
        WHERE d.run_id=?1 AND e.status='incomplete' AND e.flywheel_queued=0
          AND NOT EXISTS (SELECT 1 FROM flywheel_replay_failures f WHERE f.run_id=d.run_id)
          AND (d.candidates_json IS NOT NULL OR d.candidate_costs_json IS NOT NULL)")?;
    steps.bind_text(1, run)?;
    let mut keys = Vec::new();
    while steps.step()? == SQLITE_ROW {
        keys.push(steps.col_i64(0));
    }
    drop(steps);
    for step in keys {
        let rows = db.prepare("SELECT d.candidate_ref,d.op,d.target_arg,d.features_blob,d.is_selected,
                length(CAST(r.raw_payload AS BLOB))
            FROM decision_steps d LEFT JOIN receipts r ON d.is_selected=1 AND r.run_id=d.run_id
                AND r.step_idx=d.step_idx AND r.op=d.op AND r.target_arg=d.target_arg
                AND (SELECT count(*) FROM receipts WHERE run_id=?1 AND step_idx=?2)=1
            WHERE d.run_id=?1 AND d.step_idx=?2 ORDER BY d.cand_idx")?;
        rows.bind_text(1, run)?.bind_i64(2, step)?;
        let mut candidates = Vec::new();
        let mut costs = Vec::new();
        let mut selected = 0;
        let mut measured = 0;
        while rows.step()? == SQLITE_ROW {
            let reference = escape_json_str(&rows.col_text(0));
            if let Ok(features) = blob_to_features(&rows.col_blob(3)) {
                let values = features.iter().map(f64::to_string).collect::<Vec<_>>().join(",");
                candidates.push(format!(
                    "{{\"cand_ref\":{reference},\"op\":{},\"target_arg\":{},\"features\":[{values}],\"gate\":null}}",
                    escape_json_str(&rows.col_text(1)), escape_json_str(&rows.col_text(2))));
            }
            selected += rows.col_i64(4);
            let cost = if rows.col_is_null(5) {
                r#""calls":null,"bytes":null,"steps":null,"status":"cost_unavailable""#.to_owned()
            } else {
                measured += 1;
                format!(r#""calls":1,"bytes":{},"steps":1,"status":"measured""#, rows.col_i64(5))
            };
            costs.push(format!("{{\"cand_ref\":{reference},{cost}}}"));
        }
        drop(rows);
        let projections = [
            ("candidates_json", candidates.len() == costs.len(), candidates),
            ("candidate_costs_json", selected == 1 && measured == 1, costs),
        ];
        for (column, _, items) in projections.into_iter().filter(|(_, valid, _)| *valid) {
            db.prepare(&format!("UPDATE decision_steps SET {column}=NULL WHERE run_id=?1 AND step_idx=?2
                AND CAST({column} AS BLOB)=CAST(?3 AS BLOB)"))?
                .bind_text(1, run)?.bind_i64(2, step)?
                .bind_text(3, &format!("[{}]", items.join(",")))?.exec_done()?;
        }
    }
    Ok(())
}

// Legacy writers copied each step snapshot onto every candidate. Keep the selected
// original and all candidate rows: a cleared queue can still supply training groups.
fn compact_step_snapshots(db: &Db) -> Result<(), String> {
    ["candidates_json", "candidate_costs_json"].iter().try_for_each(|column| {
        db.exec(&format!(
            "UPDATE decision_steps SET {column} = NULL WHERE rowid IN (
                SELECT copy.rowid FROM decision_steps AS copy
                JOIN episodes AS e USING (run_id)
                JOIN decision_steps AS original USING (run_id, step_idx)
                WHERE copy.is_selected = 0 AND original.is_selected = 1
                  AND copy.{column} IS NOT NULL
                  AND e.status != 'running'
                  AND NOT EXISTS (SELECT 1 FROM flywheel_replay_failures AS f
                                  WHERE f.run_id = copy.run_id)
                  AND CAST(copy.{column} AS BLOB) = CAST(original.{column} AS BLOB)
                LIMIT 512
            )"
        ))
    })
}

pub fn run_flywheel_tick(
    db_path: &Path,
    base_model_path: &Path,
    trigger: ReplayTrigger,
    promote_local: bool,
    force_train: bool,
    force_train_bucket: bool,
) -> Result<String, String> {
    let trigger = &REPLAY_RULES[trigger as usize];
    let trigger_mode = trigger.fact;
    let started = now_ms();
    #[cfg(unix)]
    let _tick_guard = match unix_sys::try_acquire_exclusive_lock(&tick_lock_path_for(db_path))? {
        Some(g) => g,
        None => {
            return Ok(format!(
                "{{\"schema\":\"nnanything.nn-code.flywheel-tick.v1\",\"status\":\"SKIPPED_LOCK_BUSY\",\"checkedAtMs\":{started},\"triggerMode\":{}}}",
                escape_json_str(trigger_mode)
            ));
        }
    };

    let db = Db::open_unified(db_path)?;
    nn_code_state_migration::migrate_nn_code_state(&db)?;
    compact_step_snapshots(&db)?;
    if let Ok(stale) = db.prepare(
        "UPDATE episodes SET status = 'incomplete', terminal_reason = 'ORPHANED_PROCESS_EXIT', flywheel_queued = 0
         WHERE status = 'running' AND started_at_ms < ?1",
    ) {
        let _ = stale.bind_i64(1, started - 3_600_000).and_then(|s| s.exec_done());
    }
    let historical = db.prepare("SELECT DISTINCT d.run_id FROM decision_steps d JOIN episodes e USING(run_id)
        WHERE e.status='incomplete' AND e.flywheel_queued=0
          AND (d.candidates_json IS NOT NULL OR d.candidate_costs_json IS NOT NULL)")?;
    let mut runs = Vec::new();
    while historical.step()? == SQLITE_ROW {
        runs.push(historical.col_text(0));
    }
    drop(historical);
    for run in runs {
        db.with_tx(|| retire_step_snapshots(&db, &run))?;
    }
    let (queued_before, ids) = replay_batch(&db, trigger)?;
    let initial_digest = load_nnbin(base_model_path)
        .map(|m| m.digest)
        .unwrap_or_default();

    let mut replay_errors = Vec::new();
    let mut training = None;
    let mut labeled = (0usize, 0usize, 0usize);
    let outcome = (|| -> Result<_, String> {
    let (lbl_ep, lbl_grp, skip_mut, train_status, init_l, fin_l, train_acc, reg_tot, promoted, active_digest) =
        if ids.is_empty() && !force_train {
            (
                0usize,
                0usize,
                0usize,
                if queued_before == 0 { "NOOP_QUEUE_EMPTY" } else { "WAITING_FOR_EVIDENCE" }.to_string(),
                None,
                None,
                None,
                None,
                false,
                initial_digest.clone(),
            )
        } else {
            let lbl = run_flywheel_label_outcome(&db, ids, force_train_bucket)?;
            replay_errors = lbl.failures;
            labeled = (lbl.labeled_episodes, lbl.labeled_groups, lbl.skipped_mutated);
            if lbl.labeled_groups == 0 && !force_train {
                (
                    lbl.labeled_episodes,
                    lbl.labeled_groups,
                    lbl.skipped_mutated,
                    "LABELED_NO_NEW_GROUPS".to_string(),
                    None,
                    None,
                    None,
                    None,
                    false,
                    initial_digest.clone(),
                )
            } else {
                let cand_out = candidate_model_path_for(db_path, force_train_bucket);
                let cand_pkg = cand_out.with_extension("package.json");
                let prom_target = if promote_local { Some(base_model_path) } else { None };
                let tr = run_flywheel_train_outcome(
                    &db,
                    db_path,
                    base_model_path,
                    &cand_out,
                    Some(&cand_pkg),
                    prom_target,
                    force_train_bucket,
                )?;
                let r_tot = (tr.reg_anchor + tr.reg_dev + tr.reg_ver) as i64;
                training = Some(tr.json);
                (
                    lbl.labeled_episodes,
                    lbl.labeled_groups,
                    lbl.skipped_mutated,
                    tr.status,
                    tr.initial_loss,
                    tr.final_loss,
                    tr.new_train_acc,
                    Some(r_tot),
                    tr.promoted,
                    tr.active_digest,
                )
            }
        };
        Ok((lbl_ep, lbl_grp, skip_mut, train_status, init_l, fin_l, train_acc, reg_tot, promoted, active_digest))
    })();
    let (lbl_ep, lbl_grp, skip_mut, training_status, init_l, fin_l, train_acc, reg_tot, promoted, active_digest) =
        match outcome {
            Ok(out) => out,
            Err(error) => {
                replay_errors.push(error);
                (labeled.0, labeled.1, labeled.2, "CYCLE_FAILED".to_string(), None, None, None, None, false, initial_digest)
            }
        };
    let train_status = REPLAY_CYCLE_RULES.iter()
        .find(|rule| rule.fact == (!replay_errors.is_empty(), lbl_ep > 0))
        .ok_or("FLYWHEEL_CYCLE_STATE_UNDEFINED")?
        .op.unwrap_or(training_status.as_str());
    let failures_json = replay_failures_json(&db)?;

    let dur = (now_ms() - started).max(0);
    let detail_json = format!(
        "{{\"schema\":\"nnanything.nn-code.flywheel-tick.v1\",\"checkedAtMs\":{started},\"triggerMode\":{},\"queuedBefore\":{queued_before},\"labeledEpisodes\":{lbl_ep},\"labeledGroups\":{lbl_grp},\"skippedSourceMutated\":{skip_mut},\"status\":{},\"initialLoss\":{},\"finalLoss\":{},\"newTrainAccuracy\":{},\"regressionsTotal\":{},\"promoted\":{promoted},\"activeModelDigest\":{},\"durationMs\":{dur},\"trainingStatus\":{},\"training\":{},\"replayFailures\":{failures_json},\"errors\":[{}]}}",
        escape_json_str(trigger_mode),
        escape_json_str(&train_status),
        init_l.map(|v| format!("{v:.6}")).unwrap_or_else(|| "null".to_string()),
        fin_l.map(|v| format!("{v:.6}")).unwrap_or_else(|| "null".to_string()),
        train_acc.map(|v| format!("{v:.4}")).unwrap_or_else(|| "null".to_string()),
        reg_tot.map(|v| v.to_string()).unwrap_or_else(|| "null".to_string()),
        escape_json_str(&active_digest),
        escape_json_str(&training_status),
        training.as_deref().unwrap_or("null"),
        replay_errors.iter().map(|e| escape_json_str(e)).collect::<Vec<_>>().join(","),
    );

    let ins = db.prepare(
        "INSERT INTO flywheel_cycles (
           checked_at_ms, trigger_mode, queued_before, labeled_episodes, labeled_groups,
           skipped_mutated, train_status, initial_loss, final_loss, new_train_acc,
           regressions_total, promoted, active_model_hash, duration_ms, detail_json
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)",
    )?;
    ins
            .bind_i64(1, started)
            .and_then(|s| s.bind_text(2, trigger_mode))
            .and_then(|s| s.bind_i64(3, queued_before as i64))
            .and_then(|s| s.bind_i64(4, lbl_ep as i64))
            .and_then(|s| s.bind_i64(5, lbl_grp as i64))
            .and_then(|s| s.bind_i64(6, skip_mut as i64))
            .and_then(|s| s.bind_text(7, &train_status))
            .and_then(|s| s.bind_opt_f64(8, init_l))
            .and_then(|s| s.bind_opt_f64(9, fin_l))
            .and_then(|s| s.bind_opt_f64(10, train_acc))
            .and_then(|s| s.bind_opt_i64(11, reg_tot))
            .and_then(|s| s.bind_i64(12, if promoted { 1 } else { 0 }))
            .and_then(|s| s.bind_text(13, &active_digest))
            .and_then(|s| s.bind_i64(14, dur))
            .and_then(|s| s.bind_text(15, &detail_json))
            .and_then(|s| s.exec_done())?;

    append_flywheel_log_line(db_path, &detail_json);
    // Repack only over-budget stores with reusable pages. Never evict unique
    // episode evidence to meet a size target. VACUUM runs outside transactions.
    let reclaim = db.prepare("SELECT 1 FROM pragma_page_count, pragma_page_size, pragma_freelist_count
        WHERE page_count * page_size >= 200000000 AND freelist_count > 0")?;
    let over_budget = reclaim.step()? == SQLITE_ROW;
    drop(reclaim);
    if over_budget {
        db.exec("VACUUM")?;
    }
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)")?;
    if !replay_errors.is_empty() { return Err(replay_errors.join("; ")); }
    Ok(detail_json)
}

fn read_daemon_pid_meta(db_path: &Path) -> (Option<i64>, u64) {
    let pid_path = daemon_pid_path_for(db_path);
    if let Ok(txt) = fs::read_to_string(pid_path) {
        if let Ok(v) = parse_json(&txt) {
            let pid = v.field_i64("pid");
            let iv = v
                .field_i64("intervalSec")
                .map(|x| x.max(1) as u64)
                .unwrap_or(DEFAULT_FLYWHEEL_INTERVAL_SEC);
            return (pid, iv);
        }
    }
    (None, DEFAULT_FLYWHEEL_INTERVAL_SEC)
}

pub fn is_daemon_running(db_path: &Path) -> bool {
    #[cfg(unix)]
    {
        unix_sys::is_lock_held(&daemon_lock_path_for(db_path))
    }
    #[cfg(not(unix))]
    {
        let _ = db_path;
        false
    }
}

pub fn daemon_status_json(db: &Db, db_path: &Path) -> String {
    let running = is_daemon_running(db_path);
    let (pid_opt, interval_sec) = read_daemon_pid_meta(db_path);
    let pid = if running { pid_opt } else { None };

    let mut last_checked: Option<i64> = None;
    let mut last_status: Option<String> = None;
    let mut total_cycles: i64 = 0;

    if let Ok(st) = db.prepare("SELECT COUNT(*) FROM flywheel_cycles") {
        if st.step().ok() == Some(SQLITE_ROW) {
            total_cycles = st.col_i64(0);
        }
    }
    if let Ok(st) = db.prepare(
        "SELECT checked_at_ms, train_status FROM flywheel_cycles ORDER BY cycle_id DESC LIMIT 1",
    ) {
        if st.step().ok() == Some(SQLITE_ROW) {
            last_checked = Some(st.col_i64(0));
            last_status = Some(st.col_text(1));
        }
    }

    let next_due = if running {
        Some(
            last_checked
                .map(|lc| lc + (interval_sec as i64) * 1000)
                .unwrap_or_else(now_ms),
        )
    } else {
        None
    };

    format!(
        "{{\"running\":{running},\"pid\":{},\"intervalSec\":{interval_sec},\"totalCycles\":{total_cycles},\"lastCheckedAtMs\":{},\"nextCheckDueAtMs\":{},\"lastCycleStatus\":{},\"logPath\":{}}}",
        pid.map(|p| p.to_string()).unwrap_or_else(|| "null".to_string()),
        last_checked.map(|v| v.to_string()).unwrap_or_else(|| "null".to_string()),
        next_due.map(|v| v.to_string()).unwrap_or_else(|| "null".to_string()),
        last_status
            .as_ref()
            .map(|s| escape_json_str(s))
            .unwrap_or_else(|| "null".to_string()),
        escape_json_str(&flywheel_log_path_for(db_path).to_string_lossy()),
    )
}

pub fn daemon_stop(db_path: &Path) -> Result<String, String> {
    let pid_path = daemon_pid_path_for(db_path);
    if !is_daemon_running(db_path) {
        let _ = fs::remove_file(&pid_path);
        return Ok(
            "{\"schema\":\"nnanything.nn-code.flywheel-daemon.v1\",\"status\":\"not_running\",\"stoppedPid\":null}"
                .to_string(),
        );
    }

    let (pid_opt, _) = read_daemon_pid_meta(db_path);
    let pid = pid_opt.filter(|p| (2..=i32::MAX as i64).contains(p))
        .ok_or("DAEMON_PID_UNAVAILABLE: daemon lock held without a valid PID")?;
    #[cfg(unix)]
    if unsafe { unix_sys::kill(pid as std::os::raw::c_int, unix_sys::SIGTERM) } != 0 {
        return Err(format!("daemon stop failed: {}", std::io::Error::last_os_error()));
    }

    for _ in 0..60 {
        if !is_daemon_running(db_path) {
            break;
        }
        thread::sleep(Duration::from_millis(50));
    }
    if is_daemon_running(db_path) {
        return Err("DAEMON_STOP_TIMEOUT: daemon lock still held".to_string());
    }

    Ok(format!(
        "{{\"schema\":\"nnanything.nn-code.flywheel-daemon.v1\",\"status\":\"stopped\",\"stoppedPid\":{}}}",
        pid_opt
            .map(|p| p.to_string())
            .unwrap_or_else(|| "null".to_string())
    ))
}

pub fn daemon_start(
    db_path: &Path,
    base_model_path: &Path,
    interval_sec: u64,
) -> Result<String, String> {
    let eff_interval = interval_sec.max(1);
    if is_daemon_running(db_path) {
        let (cur_pid, cur_iv) = read_daemon_pid_meta(db_path);
        if cur_iv == eff_interval {
            return Ok(format!(
                "{{\"schema\":\"nnanything.nn-code.flywheel-daemon.v1\",\"status\":\"already_running\",\"pid\":{},\"intervalSec\":{cur_iv},\"dbPath\":{},\"logPath\":{}}}",
                cur_pid
                    .map(|p| p.to_string())
                    .unwrap_or_else(|| "null".to_string()),
                escape_json_str(&db_path.to_string_lossy()),
                escape_json_str(&flywheel_log_path_for(db_path).to_string_lossy()),
            ));
        }
        daemon_stop(db_path)?;
    }

    let exe = env::current_exe().map_err(|e| format!("resolve current_exe: {e}"))?;
    let mut cmd = Command::new(&exe);
    cmd.args([
        "flywheel",
        "daemon",
        "run",
        "--db-path",
        &db_path.to_string_lossy(),
        "--base-model",
        &base_model_path.to_string_lossy(),
        "--interval-sec",
        &eff_interval.to_string(),
    ])
    .env("NN_CODE_NO_AUTO_DAEMON", "1")
    .stdin(Stdio::null())
    .stdout(Stdio::null())
    .stderr(Stdio::null());

    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        // A tool host can launch nn-code with a PATH that finds rg but not Git.
        // Keep its search order and add the standard directories for replay.
        let inherited_path = env::var_os("PATH").unwrap_or_default();
        let mut paths: Vec<_> = env::split_paths(&inherited_path)
            .filter(|path| !path.as_os_str().is_empty())
            .collect();
        for directory in ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"] {
            let directory = Path::new(directory);
            if !paths.iter().any(|path| path == directory) {
                paths.push(directory.to_path_buf());
            }
        }
        cmd.env("PATH", env::join_paths(paths).map_err(|e| format!("resolve flywheel daemon PATH: {e}"))?);
        cmd.process_group(0);
    }

    let child = cmd
        .spawn()
        .map_err(|e| format!("spawn flywheel daemon failed: {e}"))?;
    let spawned_pid = child.id() as i64;

    for _ in 0..50 {
        if is_daemon_running(db_path) {
            break;
        }
        thread::sleep(Duration::from_millis(40));
    }

    let (recorded_pid, _) = read_daemon_pid_meta(db_path);
    let final_pid = recorded_pid.unwrap_or(spawned_pid);
    Ok(format!(
        "{{\"schema\":\"nnanything.nn-code.flywheel-daemon.v1\",\"status\":\"started\",\"pid\":{final_pid},\"intervalSec\":{eff_interval},\"dbPath\":{},\"logPath\":{}}}",
        escape_json_str(&db_path.to_string_lossy()),
        escape_json_str(&flywheel_log_path_for(db_path).to_string_lossy()),
    ))
}

#[cfg(unix)]
fn is_daemon_pid_alive(db_path: &Path) -> bool {
    let (Some(pid), _) = read_daemon_pid_meta(db_path) else {
        return false;
    };
    if !(2..=i32::MAX as i64).contains(&pid) {
        return false;
    }
    unsafe { unix_sys::kill(pid as std::os::raw::c_int, 0) == 0 }
}

pub fn ensure_periodic_daemon_alive(db_path: &Path, base_model_path: &Path) {
    if env::var_os("NN_CODE_NO_AUTO_DAEMON").is_some() {
        return;
    }
    #[cfg(unix)]
    if is_daemon_pid_alive(db_path) {
        return;
    }
    if !is_daemon_running(db_path) && base_model_path.is_file() {
        let _ = daemon_start(db_path, base_model_path, DEFAULT_FLYWHEEL_INTERVAL_SEC);
    }
}

pub fn daemon_run_loop(
    db_path: &Path,
    base_model_path: &Path,
    interval_sec: u64,
) -> Result<(), String> {
    let eff_interval = interval_sec.max(1);
    let lock_path = daemon_lock_path_for(db_path);
    let pid_path = daemon_pid_path_for(db_path);

    #[cfg(unix)]
    let _daemon_guard = match unix_sys::try_acquire_exclusive_lock(&lock_path)? {
        Some(g) => g,
        None => return Ok(()),
    };

    DAEMON_STOP_REQUESTED.store(false, Ordering::SeqCst);
    #[cfg(unix)]
    unix_sys::install_stop_signal_handlers(on_daemon_stop_signal);

    let pid = std::process::id();
    let pid_meta = format!(
        "{{\"pid\":{pid},\"intervalSec\":{eff_interval},\"startedAtMs\":{},\"dbPath\":{}}}",
        now_ms(),
        escape_json_str(&db_path.to_string_lossy())
    );
    if let Ok(mut f) = File::create(&pid_path) {
        let _ = f.write_all(pid_meta.as_bytes());
    }

    let interval_ms = (eff_interval as i64) * 1000;

    while !DAEMON_STOP_REQUESTED.load(Ordering::SeqCst) {
        let mut last_checked: Option<i64> = None;
        if let Ok(db) = Db::open_unified(db_path) {
            if let Ok(st) = db.prepare(
                "SELECT checked_at_ms FROM flywheel_cycles ORDER BY cycle_id DESC LIMIT 1",
            ) {
                if st.step().ok() == Some(SQLITE_ROW) {
                    last_checked = Some(st.col_i64(0));
                }
            }
        }

        let due_ms = last_checked.map(|lc| lc + interval_ms).unwrap_or(0);
        if now_ms() >= due_ms {
            let tick_result = run_flywheel_tick(
                db_path,
                base_model_path,
                ReplayTrigger::Periodic,
                true,
                false,
                false,
            );
            if let Err(error) = tick_result {
                // Replay errors have a persisted cycle anchor. Storage failures do not;
                // stop explicitly instead of repeatedly retrying an expired anchor.
                let db = Db::open_unified(db_path)?;
                let st = db.prepare("SELECT checked_at_ms FROM flywheel_cycles ORDER BY cycle_id DESC LIMIT 1")?;
                if st.step()? != SQLITE_ROW || st.col_i64(0) < due_ms {
                    let _ = fs::remove_file(&pid_path);
                    return Err(error);
                }
            }
        }

        // Wake up at least every 5s to re-evaluate wall-clock due_ms (handles macOS sleep/wake cleanly)
        // while polling DAEMON_STOP_REQUESTED every 250ms for instant deterministic shutdown.
        let wait_until = (now_ms() + 5000).min(now_ms().max(due_ms).max(now_ms() + 250));
        while !DAEMON_STOP_REQUESTED.load(Ordering::SeqCst) && now_ms() < wait_until {
            thread::sleep(Duration::from_millis(250));
        }
    }

    let _ = fs::remove_file(&pid_path);
    Ok(())
}

pub fn query_flywheel_history(db: &Db, limit: i64) -> Result<String, String> {
    let mut rows = Vec::new();
    let st = db.prepare(
        "SELECT cycle_id, checked_at_ms, trigger_mode, queued_before, labeled_episodes,
                labeled_groups, skipped_mutated, train_status, initial_loss, final_loss,
                new_train_acc, regressions_total, promoted, COALESCE(active_model_hash, ''), duration_ms, detail_json
         FROM flywheel_cycles
         ORDER BY cycle_id DESC
         LIMIT ?1",
    )?;
    st.bind_i64(1, limit.max(1))?;
    while st.step()? == SQLITE_ROW {
        // New cycles retain all failure details; old cycles keep their original projection.
        let detail = st.col_text(15);
        if parse_json(&detail).ok().and_then(|v| v.field_str("trainingStatus").map(str::to_string)).is_some() {
            rows.push(format!("{{\"cycleId\":{},{}", st.col_i64(0), &detail[1..]));
            continue;
        }
        rows.push(format!(
            "{{\"cycleId\":{},\"checkedAtMs\":{},\"triggerMode\":{},\"queuedBefore\":{},\"labeledEpisodes\":{},\"labeledGroups\":{},\"skippedSourceMutated\":{},\"status\":{},\"initialLoss\":{},\"finalLoss\":{},\"newTrainAccuracy\":{},\"regressionsTotal\":{},\"promoted\":{},\"activeModelDigest\":{},\"durationMs\":{}}}",
            st.col_i64(0),
            st.col_i64(1),
            escape_json_str(&st.col_text(2)),
            st.col_i64(3),
            st.col_i64(4),
            st.col_i64(5),
            st.col_i64(6),
            escape_json_str(&st.col_text(7)),
            st.col_opt_f64(8).map(|v| format!("{v:.6}")).unwrap_or_else(|| "null".to_string()),
            st.col_opt_f64(9).map(|v| format!("{v:.6}")).unwrap_or_else(|| "null".to_string()),
            st.col_opt_f64(10).map(|v| format!("{v:.4}")).unwrap_or_else(|| "null".to_string()),
            st.col_opt_i64(11).map(|v| v.to_string()).unwrap_or_else(|| "null".to_string()),
            st.col_i64(12) != 0,
            escape_json_str(&st.col_text(13)),
            st.col_i64(14),
        ));
    }
    Ok(format!(
        "{{\"schema\":\"nnanything.nn-code.flywheel-history.v1\",\"count\":{},\"cycles\":[{}]}}",
        rows.len(),
        rows.join(",")
    ))
}

pub fn query_flywheel_status(
    db: &Db,
    db_path: &Path,
    active_model_path: Option<&Path>,
) -> Result<String, String> {
    let total_ep = {
        let s = db.prepare("SELECT COUNT(*) FROM episodes")?;
        if s.step()? == SQLITE_ROW { s.col_i64(0) } else { 0 }
    };
    let (queued_ep, ready_ep) = {
        let s = db.prepare(&format!("SELECT COUNT(*), COUNT(*) FILTER (WHERE ready) FROM ({REPLAY_QUEUE})"))?;
        if s.step()? != SQLITE_ROW { return Err("REPLAY_COUNTS_UNAVAILABLE".into()); }
        (s.col_i64(0), s.col_i64(1))
    };
    let ref_steps = {
        let s = db.prepare("SELECT COUNT(*) FROM decision_steps WHERE gate_refused IS NOT NULL")?;
        if s.step()? == SQLITE_ROW { s.col_i64(0) } else { 0 }
    };
    let labeled_rows = {
        let s = db.prepare("SELECT COUNT(*) FROM decision_steps WHERE oracle_allowed IS NOT NULL")?;
        if s.step()? == SQLITE_ROW { s.col_i64(0) } else { 0 }
    };

    let counts = db.prepare(&partition_query(&format!(
        "SELECT COUNT(*) FILTER (WHERE partition_bucket='train'),
                COUNT(*) FILTER (WHERE partition_bucket='dev'),
                COUNT(*) FILTER (WHERE partition_bucket='verification'),
                (SELECT COUNT(*) FROM conflicts),
                (SELECT COUNT(*) FROM (SELECT DISTINCT run_id,step_idx FROM labeled WHERE oracle_source='{DIAGNOSTIC}')),
                (SELECT COUNT(*) FROM (SELECT DISTINCT run_id,step_idx FROM labeled WHERE (oracle_source IS NOT '{NATURAL}' OR source_id IS NULL) AND oracle_source IS NOT '{DIAGNOSTIC}')),
                (SELECT COUNT(*) FROM flywheel_replay_failures WHERE status='pending_evidence'),
                (SELECT COUNT(DISTINCT source_id) FROM labeled WHERE oracle_source='{NATURAL}')
         FROM (SELECT DISTINCT run_id, step_idx, partition_bucket FROM eligible)"
    )))?;
    counts.bind_text(1, NATURAL)?;
    if counts.step()? != SQLITE_ROW { return Err("PARTITION_COUNTS_UNAVAILABLE".into()); }
    let isolation = format!("{{\"key\":\"source_id\",\"independentEvidence\":false,\"conflictingRepositories\":{},\"diagnosticGroups\":{},\"legacyGroups\":{},\"pendingEvidenceEpisodes\":{},\"naturalSources\":{}}}",
        counts.col_i64(3), counts.col_i64(4), counts.col_i64(5), counts.col_i64(6), counts.col_i64(7));
    let stops = db.prepare("SELECT COUNT(*),
        COUNT(*) FILTER (WHERE terminal_reason='BLOCKING_SITE_GAP_PRESENT'),
        COUNT(*) FILTER (WHERE terminal_reason='MODEL_ABSTAINED_ACHIEVED_AVAILABLE'),
        COUNT(*) FILTER (WHERE terminal_reason='MODEL_ABSTAINED_NOT_FOUND_AVAILABLE'),
        COUNT(*) FILTER (WHERE terminal_reason='STEP_BUDGET_EXHAUSTED')
        FROM episodes WHERE status='incomplete'")?;
    if stops.step()? != SQLITE_ROW { return Err("STOP_COUNTS_UNAVAILABLE".into()); }
    let other = stops.col_i64(0) - (1..=4).map(|i| stops.col_i64(i)).sum::<i64>();
    let incomplete = format!("{{\"total\":{},\"blockingGap\":{},\"achievedAvailable\":{},\"notFoundAvailable\":{},\"budgetExhausted\":{},\"otherOrHistorical\":{other}}}",
        stops.col_i64(0), stops.col_i64(1), stops.col_i64(2), stops.col_i64(3), stops.col_i64(4));

    let model_json = match active_model_path.and_then(|p| load_nnbin(p).ok().map(|m| (p, m))) {
        Some((p, m)) => format!(
            "{{\"path\":{},\"modelId\":{},\"version\":{},\"digest\":{}}}",
            escape_json_str(&p.to_string_lossy()),
            escape_json_str(&m.model_id),
            escape_json_str(&m.version),
            escape_json_str(&m.digest),
        ),
        None => "null".to_string(),
    };

    let daemon_json = daemon_status_json(db, db_path);
    let archives = db.prepare("SELECT COUNT(archived_at_ms) FROM flywheel_worktrees")?;
    archives.step()?;
    let archived = archives.col_i64(0);
    let replay_failures = replay_failures_json(db)?;

    Ok(format!(
        "{{\"schema\":\"nnanything.nn-code.flywheel-status.v1\",\"totalEpisodes\":{total_ep},\"archivedWorktreeEpisodes\":{archived},\"queuedEpisodes\":{queued_ep},\"readyEpisodes\":{ready_ep},\"gateRefusals\":{ref_steps},\"labeledCandidateRows\":{labeled_rows},\"buckets\":{{\"trainGroups\":{},\"devGroups\":{},\"verificationGroups\":{}}},\"sourceIsolation\":{isolation},\"incomplete\":{incomplete},\"activeModel\":{model_json},\"daemon\":{daemon_json},\"replayFailures\":{replay_failures}}}",
        counts.col_i64(0), counts.col_i64(1), counts.col_i64(2),
    ))
}

#[test]
fn deleted_worktree_replay() {
    db_recovery_for_ordinary_repo();
    if !Path::new("/Volumes/extension/playground/proj-cb4a27fd").is_dir() { return; }
    let db = Db::open_unified(Path::new(":memory:")).unwrap();
    db.exec("INSERT INTO episodes(run_id,repo_id,repo_root,query_kind,target_symbol,language_filter,authorized_scopes,result_mode,max_depth,max_steps,steps_executed,model_id,model_blake3,status,flywheel_queued,started_at_ms,duration_ms) VALUES ('legacy','id','/Volumes/extension/playground/proj-cb4a27fd/gone-20000101','symbols','a','ts','[]','all',1,2,1,'id','digest','incomplete',1,0,0); INSERT INTO flywheel_replay_failures VALUES('legacy',0,'LABEL_EVIDENCE_SEARCH_FAILED run=legacy: repository missing','restore','pending_evidence')").unwrap();
    assert_eq!(replay_batch(&db, &REPLAY_RULES[1]).unwrap(), (0, vec![]));
    assert_eq!(replay_batch(&db, &REPLAY_RULES[0]).unwrap(), (0, vec![]));
}

#[cfg(test)]
fn db_recovery_for_ordinary_repo() {
    let db = Db::open_unified(Path::new(":memory:")).unwrap();
    db.exec("INSERT INTO episodes(run_id,repo_id,repo_root,query_kind,target_symbol,language_filter,authorized_scopes,result_mode,max_depth,max_steps,steps_executed,model_id,model_blake3,status,flywheel_queued,started_at_ms,duration_ms) VALUES ('normal','id','/home/ci/missing-20000101','symbols','a','ts','[]','all',1,2,1,'id','digest','incomplete',1,0,0)").unwrap();
    assert_eq!(replay_batch(&db, &REPLAY_RULES[0]).unwrap(), (1, vec!["normal".to_owned()]));
}
