//! Rebuildable local summaries. The episode database owns all payloads and evidence.
use super::{
    build_trace_json, escape_json_str as quote, parse_json, resolve_paths, BrowserDb, BrowserOp,
    JsonVal, SqlParam,
};
#[cfg(unix)]
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::{fs, io::Write, path::Path};

fn private_dir(path: &Path) -> Result<(), String> {
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    builder.mode(0o700);
    match builder.create(path) {
        Ok(()) => Ok(()),
        Err(e)
            if e.kind() == std::io::ErrorKind::AlreadyExists
                && path.symlink_metadata().is_ok_and(|m| m.is_dir()) =>
        {
            Ok(())
        }
        Err(e) => Err(e.to_string()),
    }
}

fn save(dir: &Path, key: &str, body: &str) -> Result<(), String> {
    let file = dir.join(format!("{key}.json"));
    let tmp = dir.join(format!(".{key}.{}.tmp", std::process::id()));
    let mut options = fs::OpenOptions::new();
    #[cfg(unix)]
    options.mode(0o600);
    let mut out = options
        .write(true)
        .create_new(true)
        .open(&tmp)
        .map_err(|e| e.to_string())?;
    let result = out.write_all(body.as_bytes()).and_then(|_| {
        drop(out);
        fs::rename(&tmp, &file)
    });
    if result.is_err() {
        let _ = fs::remove_file(tmp);
    }
    result.map_err(|e| e.to_string())
}

fn number(v: &JsonVal, k: &str) -> String {
    v.field_i64(k)
        .map_or_else(|| "null".into(), |n| n.to_string())
}

fn flag(v: &JsonVal, k: &str) -> String {
    v.field_bool(k)
        .map_or_else(|| "null".into(), |b| b.to_string())
}

fn project(
    trace: &JsonVal,
    goal: &JsonVal,
    key: &str,
    split: &str,
    buttons: &std::collections::HashMap<i64, i64>,
) -> Result<String, String> {
    let mut conditions = Vec::new();
    for c in trace
        .field("goalLedger")
        .and_then(JsonVal::as_arr)
        .ok_or("ledger")?
    {
        let kind = match c.field_str("kind") {
            Some(
                k @ ("fill_slot" | "extract_items" | "dismiss_modal" | "reach_text"
                | "click_target"),
            ) => k,
            _ => "unknown",
        };
        conditions.push(format!(
            r#"{{"kind":{},"target":{},"observed":{},"required":{},"status":{}}}"#,
            quote(kind),
            number(c, "targetCount"),
            number(c, "currentCount"),
            flag(c, "required"),
            quote(match c.field_str("status") {
                Some(v @ ("satisfied" | "pending" | "failed")) => v,
                _ => "unknown",
            })
        ));
    }
    let mut frames = Vec::new();
    for f in trace
        .field("frames")
        .and_then(JsonVal::as_arr)
        .ok_or("frames")?
    {
        let count = buttons
            .get(&f.field_i64("frameId").ok_or("frame")?)
            .ok_or("frame summary")?;
        frames.push(format!(r#"{{"frameId":{},"stepIdx":{},"loading":{},"modal":{},"auth":{},"payment":{},"risk":{},"gap":{},"scrollY":{},"exposedButtons":{}}}"#,
            number(f,"frameId"),number(f,"stepIdx"),flag(f,"visualLoading"),flag(f,"hasBlockingModal"),
            flag(f,"hasAuthBarrier"),flag(f,"hasPaymentBarrier"),flag(f,"hasCaptchaBarrier"),
            flag(f,"unassessedBlockingGap"),number(f,"scrollY"),count));
    }
    let mut steps = Vec::new();
    for s in trace
        .field("steps")
        .and_then(JsonVal::as_arr)
        .ok_or("steps")?
    {
        let op = s
            .field_str("op")
            .and_then(BrowserOp::from_str)
            .map_or("unknown", |o| o.as_str());
        let state = match s.field_str("actuationStatus") {
            Some(k @ ("executed" | "terminal" | "refused_stale" | "refused_risk" | "refused")) => k,
            _ => "unknown",
        };
        steps.push(format!(r#"{{"stepIdx":{},"op":{},"actuation":{},"beforeFrameId":{},"receiptId":{},"afterFrameId":{},"extractedDelta":{},"noEffect":{},"focused":{},"echoMatched":{}}}"#,
            number(s,"stepIdx"),quote(op),quote(state),number(s,"beforeFrameId"),number(s,"receiptId"),
            number(s,"afterFrameId"),number(s,"extractedDelta"),flag(s,"noEffect"),flag(s,"focusAcquired"),flag(s,"echoMatched")));
    }
    let status = match trace.field_str("status") {
        Some(k @ ("Achieved" | "PausedHuman" | "Rejected" | "Unachievable")) => k,
        _ => "incomplete",
    };
    let mode = match goal
        .field("statusCondition")
        .and_then(|v| v.field_str("mode"))
    {
        Some(k @ ("IF" | "WHEN" | "UNTIL")) => k,
        _ if goal.field("whenAppears").is_some() => "WHEN",
        _ => "none",
    };
    let event = goal
        .field("statusCondition")
        .and_then(|v| v.field_str("event"))
        .filter(|v| {
            super::browser_tables::TRIGGER_BASELINES
                .iter()
                .any(|(k, _)| k == v)
        });
    let reason = match trace.field_str("stopReason") {
        Some(
            v @ ("GOAL_ACHIEVED"
            | "OBSERVATION_INCOMPLETE"
            | "STEP_BUDGET_EXHAUSTED"
            | "EVIDENCE_WRITE_ERROR"
            | "RISK_CONTROL_DETECTED"
            | "HUMAN_HANDOFF_REQUIRED"
            | "TRIGGER_TIMEOUT"
            | "EDGE_UNKNOWN"
            | "EDGE_EXPIRED"
            | "EDGE_POSTCONDITION_MISSING"
            | "EDGE_NOT_OBSERVED"
            | "EDGE_PROOF_PREEXISTING"
            | "WAIT_LIMIT_REACHED"
            | "WAIT_SOURCE_MISSING"),
        ) => v,
        _ => "unknown",
    };
    Ok(format!(
        r#"{{"schema":"nn-browser.memory.v1","episodeRef":{},"split":{},"mode":{},"event":{},"goal":[{}],"frames":[{}],"steps":[{}],"status":{},"stopReason":{},"observationComplete":{},"trainingApproved":false}}"#,
        quote(key),
        quote(split),
        quote(mode),
        event.map_or_else(|| "null".into(), quote),
        conditions.join(","),
        frames.join(","),
        steps.join(","),
        quote(status),
        quote(reason),
        status != "incomplete" && trace.field_bool("observationComplete") == Some(true)
    ))
}

pub fn episode(db: &BrowserDb, path: &Path, id: &str, publish: bool) -> Result<String, String> {
    let rows = db.query(
        "SELECT (SELECT MIN(cond_row_id) FROM goal_ledger WHERE run_id=?1),created_at_ms,split_bucket,goal_json FROM episodes WHERE run_id=?1",
        &[SqlParam::Text(id.to_owned())],
    )?;
    let row = rows.first().ok_or("episode")?;
    let split = row[2].as_str();
    if !matches!(split, "train" | "dev" | "verification") {
        return Err("split".into());
    }
    let key = format!("{}-{}", row[1].as_i64(), row[0].as_i64());
    let trace = parse_json(&build_trace_json(db, id, false)?).map_err(|_| "trace")?;
    let goal = parse_json(row[3].as_str()).map_err(|_| "goal")?;
    let counts = db
        .query(
            "SELECT f.frame_id,COUNT(e.elem_row_id) FROM viewport_frames f
        LEFT JOIN viewport_elements e ON e.frame_id=f.frame_id AND e.run_id=f.run_id
        AND e.tag='button' AND e.exposure_state='exposed' WHERE f.run_id=?1 GROUP BY f.frame_id",
            &[SqlParam::Text(id.into())],
        )?
        .into_iter()
        .map(|r| (r[0].as_i64(), r[1].as_i64()))
        .collect();
    let body = project(&trace, &goal, &key, split, &counts)?;
    // Interrupted runs remain visible in recall. A concurrent reader must not
    // replace the eventual terminal index with an earlier snapshot.
    if !publish
        || !matches!(
            trace.field_str("status"),
            Some("Achieved" | "Unachievable" | "Rejected" | "PausedHuman")
        )
    {
        return Ok(body);
    }
    let mut root = path.as_os_str().to_owned();
    root.push(".memory");
    let root = Path::new(&root);
    private_dir(root)?;
    let dir = root.join(split);
    private_dir(&dir)?;
    save(&dir, &key, &body)?;
    Ok(body)
}

pub fn recall(args: &[String]) -> Result<String, String> {
    let rebuild = args.last().is_some_and(|a| a == "--rebuild");
    let args = if rebuild {
        &args[..args.len() - 1]
    } else {
        args
    };
    let (mut db_path, mut split) = (None, None);
    for pair in args.chunks(2) {
        let [flag, value] = pair else {
            return Err("argument".into());
        };
        match flag.as_str() {
            "--db-path" if db_path.is_none() => db_path = Some(value.as_str()),
            "--split"
                if split.is_none()
                    && matches!(value.as_str(), "train" | "dev" | "verification") =>
            {
                split = Some(value.as_str())
            }
            _ => return Err("argument".into()),
        }
    }
    let split = split.ok_or("missing split")?;
    let path = resolve_paths(db_path, None, None).db_path;
    let db = BrowserDb::query_only(&path)?;
    db.exec_batch("BEGIN")?;
    // Compare only identical original goals within a source. Never export either value.
    let rows = db.query(
        "WITH families AS (SELECT source_family,COUNT(DISTINCT split_bucket)>1 AS conflict
        FROM episodes GROUP BY source_family)
        SELECT run_id,dense_rank() OVER(ORDER BY source_family,goal_json),conflict
        FROM episodes JOIN families USING(source_family) WHERE split_bucket=?1
        ORDER BY 2,created_at_ms,run_id",
        &[SqlParam::Text(split.into())],
    )?;
    let mut groups = Vec::new();
    for group in rows.chunk_by(|a, b| a[1].as_i64() == b[1].as_i64()) {
        let entries = group
            .iter()
            .map(|r| episode(&db, &path, r[0].as_str(), rebuild))
            .collect::<Result<Vec<_>, _>>()?;
        groups.push(format!(
            r#"{{"sourceConflict":{},"episodes":[{}]}}"#,
            group[0][2].as_i64() != 0,
            entries.join(",")
        ));
    }
    Ok(format!(
        r#"{{"split":{},"groups":[{}],"trainingApproved":false}}"#,
        quote(split),
        groups.join(",")
    ))
}
