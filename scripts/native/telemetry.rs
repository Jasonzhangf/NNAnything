use super::*;

pub fn version() -> String {
    format!(
        "{}+{}",
        CLI_VERSION,
        option_env!("BUILD_GIT_SHA").unwrap_or("unknown")
    )
}

pub struct Context {
    pub caller: String,
    pub task: Option<String>,
    pub source: &'static str,
    pub digest: Option<String>,
    pub failure: Option<String>,
    pub path: PathBuf,
}
impl Context {
    pub fn new(path: PathBuf, caller: Option<String>) -> Self {
        Self {
            caller: caller
                .or_else(|| env::var("NN_CALLER").ok())
                .unwrap_or_else(|| "unknown".into()),
            task: env::var("NN_TASK_ID")
                .or_else(|_| env::var("HA_TASK_ID"))
                .ok(),
            source: "unknown",
            digest: None,
            failure: None,
            path,
        }
    }
    pub fn open(&mut self) -> Result<Db, String> {
        // Inference requires SQL working state even when the authority is unwritable.
        let open = |path: &Path| {
            let db = Db::open_unified(path)?;
            ensure_write_schema(&db)?;
            Ok::<_, String>(db)
        };
        open(&self.path).or_else(|e| {
            self.failure = Some(e);
            open(Path::new(":memory:"))
        })
    }
    pub fn stamp(&self, db: &Db, id: &str) -> Result<(), String> {
        let st=db.prepare("UPDATE episodes SET caller_app=?1,caller_task_id=?2,binary_version=?3,model_source=?4,error_code=CASE WHEN status IN ('rejected','incomplete') OR terminal_reason='SYMBOL_LIMIT' THEN terminal_reason END WHERE run_id=?5")?;
        st.bind_text(1, &self.caller)?
            .bind_opt_text(2, self.task.as_deref())?
            .bind_text(3, &version())?
            .bind_text(4, self.source)?
            .bind_text(5, id)?
            .exec_done()?;
        Ok(())
    }
    pub fn emit(&self, text: &str) {
        emit(
            text,
            &self.path,
            &self.caller,
            self.source,
            &version(),
            self.digest.as_deref(),
            self.failure.as_deref(),
        );
    }
}

pub fn emit(
    text: &str,
    path: &Path,
    caller: &str,
    source: &str,
    binary: &str,
    digest: Option<&str>,
    failure: Option<&str>,
) {
    let mut output: Value = serde_json::from_str(text).expect("internal query JSON");
    let mut receipt =
        object!({"status":"persisted","dbPath":path,"callerApp":caller,"modelSource":source});
    if let Some(e) = failure {
        receipt["status"] = "write_failed".into();
        receipt["error"] = object!(e);
    }
    output["telemetry"] = receipt;
    output["binaryVersion"] = object!(binary);
    output["modelSource"] = object!(source);
    output["modelDigest"] = object!(digest);
    output_line(&output.to_string());
}

pub fn summary(args: &[String]) -> Result<Value, String> {
    let mut hours = 24i64;
    let mut caller = None;
    let mut path = None;
    let mut args = args.iter().map(String::as_str);
    if args.next() != Some("summary") {
        return Err("expected telemetry summary".into());
    }
    while let Some(key) = args.next() {
        let value = args.next().ok_or("missing option value")?;
        match key {
            "--since-hours" => hours = value.parse().map_err(|_| "invalid hours")?,
            "--caller" => caller = Some(value),
            "--db-path" => path = Some(value),
            _ => return Err(format!("unknown option {key}")),
        }
    }
    let since = hours
        .checked_mul(3600000)
        .filter(|_| hours > 0)
        .ok_or("invalid hours")?;
    let db = Db::open_readonly(&resolve_db_path(path))?;
    let st=db.prepare("SELECT caller_app,binary_version,model_source,e.status,error_code,terminal_reason,duration_ms,flywheel_queued,flywheel_queued=1 AND f.run_id IS NULL FROM episodes e LEFT JOIN flywheel_replay_failures f USING(run_id) WHERE started_at_ms>=?1 AND (?2 IS NULL OR caller_app=?2) ORDER BY duration_ms")?;
    st.bind_i64(1, now_ms() - since)?.bind_opt_text(2, caller)?;
    let mut groups: [BTreeMap<String, usize>; 6] = Default::default();
    let mut times = Vec::new();
    let (mut queued, mut ready) = (0, 0);
    while st.step()? == SQLITE_ROW {
        for (i, group) in groups.iter_mut().enumerate() {
            if i == 5 && st.col_text(3) != "incomplete" {
                continue;
            }
            if let Some(key) = st.col_opt_text(i as i32) {
                *group.entry(key).or_default() += 1;
            }
        }
        times.push(st.col_i64(6));
        queued += st.col_i64(7);
        ready += st.col_i64(8);
    }
    let total = times.len();
    let percentile = |p: usize| times.get((total * p).div_ceil(100).saturating_sub(1));
    let statuses = groups[3]
        .iter()
        .map(|(s, n)| (s, object!({"count":n,"ratio":*n as f64/total as f64})))
        .collect::<BTreeMap<_, _>>();
    let top = |i: usize| {
        let mut rows = groups[i].iter().collect::<Vec<_>>();
        rows.sort_by_key(|(_, n)| std::cmp::Reverse(**n));
        rows.iter()
            .take(10)
            .map(|(code, n)| object!({"code":code,"count":n}))
            .collect::<Vec<_>>()
    };
    Ok(
        object!({"totalRuns":total,"byCallerApp":groups[0],"byBinaryVersion":groups[1],"byModelSource":groups[2],"byStatus":statuses,"topErrorCodes":top(4),"topBlockingGaps":top(5),"latencyMs":{"p50":percentile(50),"p95":percentile(95)},"flywheelPool":{"total":total,"queued":queued,"ready":ready}}),
    )
}

thread_local! {
    static CAPTURE: std::cell::RefCell<Option<String>> = const { std::cell::RefCell::new(None) };
}
pub(crate) fn output_line(text: &str) {
    CAPTURE.with(|slot| {
        let mut slot = slot.borrow_mut();
        match slot.as_mut() {
            Some(out) => out.push_str(text),
            None => println!("{text}"),
        }
    });
}
pub(crate) fn capture(run: impl FnOnce() -> ExitCode) -> (ExitCode, String) {
    struct CaptureGuard(Option<String>);
    impl Drop for CaptureGuard {
        fn drop(&mut self) { CAPTURE.with(|slot| { *slot.borrow_mut() = self.0.take(); }); }
    }
    let outer = CAPTURE.with(|slot| slot.borrow_mut().replace(String::new()));
    let _guard = CaptureGuard(outer);
    let rc = run();
    let text = CAPTURE.with(|slot| slot.borrow_mut().take().expect("active capture"));
    (rc, text)
}
