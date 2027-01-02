use super::*;
use browser_release::Release;
use serde_json::{json, Value};
use std::collections::BTreeMap;

pub struct Caller {
    pub app: String,
    pub task: SqlParam,
}
impl Caller {
    pub fn new(app: Option<String>) -> Self {
        let task = ["NN_TASK_ID", "HA_TASK_ID"]
            .into_iter()
            .find_map(|k| env::var(k).ok().filter(|s| !s.is_empty()));
        Self {
            app: app
                .or_else(|| env::var("NN_CALLER").ok())
                .unwrap_or_else(|| "unknown".into()),
            task: task.map_or(SqlParam::Null, SqlParam::Text),
        }
    }
    pub fn emit(
        &self,
        paths: &ResolvedPaths,
        r: &Release,
        chips: Option<&browser_modular_chips::BrowserChipBundle>,
        mut body: Value,
        exit: i32,
        written: Result<(), String>,
    ) -> i32 {
        r.stamp(&mut body);
        let chips_enabled = browser_modular_chips::should_enable_browser_chips(
            paths.explicit_chips,
            paths.explicit_model,
        )
        .unwrap_or(false);
        body["telemetry"] = receipt_with_chips(paths, &self.app, r.source, chips, chips_enabled, written);
        if exit == EXIT_USAGE_OR_ERROR && body["errorCode"] != "INVALID_GOAL_SPEC" {
            eprintln!("{body}");
        } else {
            println!("{body}");
        }
        exit
    }
}

pub fn receipt(
    paths: &ResolvedPaths,
    app: &str,
    source: &str,
    written: Result<(), String>,
) -> Value {
    let chips_enabled = browser_modular_chips::should_enable_browser_chips(
        paths.explicit_chips,
        paths.explicit_model,
    )
    .unwrap_or(false);
    receipt_with_chips(paths, app, source, None, chips_enabled, written)
}

pub fn receipt_with_chips(
    paths: &ResolvedPaths,
    app: &str,
    source: &str,
    chips: Option<&browser_modular_chips::BrowserChipBundle>,
    chips_enabled: bool,
    written: Result<(), String>,
) -> Value {
    let chip_summary =
        browser_modular_chips::chip_sources_summary(chips, &paths.chips_dir, chips_enabled);
    let mut info = json!({
        "dbPath": paths.db_path,
        "callerApp": app,
        "modelSource": source,
        "chipsDir": paths.chips_dir,
        "chipSources": chip_summary["chipSources"],
        "chipDigests": chip_summary["chipDigests"],
        "status": "persisted"
    });
    if let Err(error) = written {
        info["status"] = json!("write_failed");
        info["error"] = json!(error);
    }
    info
}

fn top(counts: BTreeMap<String, usize>) -> Value {
    let mut rows: Vec<_> = counts.into_iter().collect();
    rows.sort_by_key(|r| std::cmp::Reverse(r.1));
    Value::Array(
        rows.into_iter()
            .take(10)
            .map(|(code, count)| json!({"code":code,"count":count}))
            .collect(),
    )
}
pub fn summary(args: &[String]) -> Result<Value, String> {
    let mut hours = 24i64;
    let mut app = None;
    let mut path = None;
    let mut pairs = args.chunks_exact(2);
    for pair in &mut pairs {
        let v = &pair[1];
        match pair[0].as_str() {
            "--since-hours" => hours = v.parse().map_err(|_| "invalid hours")?,
            "--caller" => app = Some(v.clone()),
            "--db-path" => path = Some(v.as_str()),
            _ => return Err("invalid summary argument".into()),
        }
    }
    if !pairs.remainder().is_empty() || hours <= 0 {
        return Err("invalid summary arguments".into());
    }
    let since = now_ms() - hours.checked_mul(3600000).ok_or("invalid hours")?;
    let db_path = resolve_paths(path, None, None).db_path;
    let db = BrowserDb::query_only(&db_path).or_else(|_| BrowserDb::read_only(&db_path))?;
    db.exec_batch("BEGIN")?;
    let cols = db.query("PRAGMA table_info(episodes)", &[])?;
    let select = ["caller_app", "binary_version", "model_source", "error_code"].map(|key| {
        if cols.iter().any(|r| r[1].as_str() == key) {
            key
        } else if key == "error_code" {
            "NULL"
        } else {
            "'unknown'"
        }
    });
    let filter = format!("goal_kind<>'curriculum_anchor' AND created_at_ms>=?1 AND (?2 IS NULL OR {}=?2)", select[0]);
    let params = [
        SqlParam::Int(since),
        app.map_or(SqlParam::Null, SqlParam::Text),
    ];
    let rows=db.query(&format!("SELECT {},status,stop_reason,updated_at_ms-created_at_ms FROM episodes WHERE {filter} ORDER BY 7",select.join(",")),&params)?;
    let n = rows.len();
    let group = |idx: usize| {
        let mut counts = BTreeMap::new();
        for row in &rows {
            let key = row[idx].as_str();
            if !key.is_empty() {
                *counts.entry(key.to_owned()).or_insert(0usize) += 1;
            }
        }
        counts
    };
    let statuses: BTreeMap<_, _> = group(4)
        .into_iter()
        .map(|(k, count)| (k, json!({"count":count,"ratio":count as f64/n as f64})))
        .collect();
    let percentile = |p: usize| {
        rows.get((n * p).div_ceil(100).saturating_sub(1))
            .map(|r| r[6].as_i64())
    };
    let mut gaps = BTreeMap::new();
    for row in &rows {
        if row[4].as_str() != "Achieved" && !row[5].as_str().is_empty() {
            *gaps.entry(row[5].as_str().to_owned()).or_default() += 1;
        }
    }
    let mut out = json!({"totalRuns":n,"byCallerApp":group(0),"byBinaryVersion":group(1),"byModelSource":group(2),"byStatus":statuses,"topErrorCodes":top(group(3)),"topBlockingGaps":top(gaps),"latencyMs":{"p50":percentile(50),"p95":percentile(95)}});
    if db.query_i64(
        "SELECT count(*) FROM sqlite_master WHERE type='table' AND name='decision_steps'",
        &[],
    )? != 0
    {
        let pool=db.query(&format!("SELECT count(*),sum(label_status='unlabeled'),sum(label_status='labeled' AND gold_idx>=0) FROM decision_steps WHERE run_id IN (SELECT run_id FROM episodes WHERE {filter})"),&params)?;
        out["flywheelPool"] = json!({"total":pool[0][0].as_i64(),"queued":pool[0][1].as_i64(),"ready":pool[0][2].as_i64()});
    }
    Ok(out)
}
