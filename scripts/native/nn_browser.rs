#![allow(dead_code)]
// nn-browser: Single-table pure-viewport browser engine & causal flywheel CLI.
// Strictly uses one SQLite WAL authority store (~/.nn-node/nn_browser_state.sqlite3),
// one 64-dim NNBIN001 policy model (~/.nn-node/models/nn-browser-policy.nnbin),
// and one thin humanized viewport driver (application/browser-runner/driver.mjs).

mod browser_chips;
mod browser_features;
mod browser_flywheel;
mod browser_memory;
mod browser_modular_chips;
mod browser_teacher;
mod browser_release;
mod browser_telemetry;
use browser_release::{Release,VERSION};
use serde_json::{Value,json};
mod browser_schema;
mod browser_tables;
use nn_native::{json, nnbin, sha256};

use std::collections::{HashMap, HashSet};
use std::env;
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::thread;
use std::time::Duration;

use browser_features::{
    detect_feature_collisions, candidates_with_timer, ActionCandidate, DecisionContext,
    ElementSnapshot, FrameSnapshot, LedgerCondition, TargetAttemptHistory,
    BROWSER_FEATURE_SLOT_NAMES, NN_BROWSER_POLICY_ENCODER_VERSION,
};
use browser_flywheel::{
    bootstrap_browser_model, classify_goal_layout_bucket, label_unlabeled_decisions,
    load_labeled_groups, now_ms, rebucket_episodes_by_layout_family, run_flywheel_tick,
    serialize_candidates_json, validate_split_bucket_tables,
};
use browser_schema::{BrowserDb, SqlParam};
use browser_tables::{
    validate_isolated_profile_id, BrowserOp, BROWSER_CONFIG, BROWSER_OBJECTS,
    DEFAULT_MAX_STEPS, Truth, RiskObservation, RECOVERY_STABLE_MS, RECOVERY_MAX_MS,
    ElementProperty, ELEMENT_PROPERTIES, ElementRelation, ELEMENT_RELATIONS,
};
use json::{escape_json_str, parse_json, JsonVal};


const EXIT_OK: i32 = 0;
const EXIT_USAGE_OR_ERROR: i32 = 1;
const EXIT_VERIFICATION_FAILED: i32 = 2;
const EXIT_UNACHIEVABLE_OR_PAUSED: i32 = 3;
const EXIT_PROFILE_GATE_REFUSED: i32 = 4;

struct ResolvedPaths {
    home_dir: PathBuf,
    db_path: PathBuf,
    model_path: PathBuf,
    chips_dir: PathBuf,
    driver_path: Option<PathBuf>,
    explicit_model: bool,
    explicit_chips: bool,
    training_target: bool,
}
fn default_nn_home()->PathBuf {
    env::var_os("NN_NODE_HOME").filter(|v|!v.is_empty()).map(PathBuf::from)
        .unwrap_or_else(||PathBuf::from(env::var_os("HOME").unwrap_or_default()).join(".nn-node"))
}

fn resolve_paths(
    db_flag: Option<&str>,
    model_flag: Option<&str>,
    driver_flag: Option<&str>,
) -> ResolvedPaths {
    resolve_paths_with_chips(db_flag, model_flag, driver_flag, None)
}

fn resolve_paths_with_chips(
    db_flag: Option<&str>,
    model_flag: Option<&str>,
    driver_flag: Option<&str>,
    chips_flag: Option<&str>,
) -> ResolvedPaths {
    let home_dir = default_nn_home();
    let db_path = db_flag
        .map(PathBuf::from)
        .or_else(|| {
            env::var("NN_BROWSER_DB_PATH")
                .ok()
                .filter(|s| !s.trim().is_empty())
                .map(PathBuf::from)
        })
        .unwrap_or_else(|| home_dir.join("nn_browser_state.sqlite3"));
    let model=model_flag.map(PathBuf::from).or_else(||env::var_os("NN_BROWSER_MODEL_PATH").map(PathBuf::from));
    let explicit_model=model.is_some();
    let model_path=model.unwrap_or_else(||home_dir.join("models/nn-browser-policy.nnbin"));
    let chips = chips_flag
        .map(PathBuf::from)
        .or_else(|| {
            env::var("NN_BROWSER_CHIPS_DIR")
                .ok()
                .filter(|s| !s.trim().is_empty())
                .map(PathBuf::from)
        });
    let explicit_chips = chips.is_some();
    let chips_dir = chips.unwrap_or_else(|| home_dir.join("chips/nn-browser"));
    let driver_path=driver_flag.map(PathBuf::from).or_else(||["NN_BROWSER_DRIVER","NN_BROWSER_DRIVER_PATH"].into_iter().find_map(env::var_os).map(PathBuf::from));
    ResolvedPaths {
        explicit_model,
        explicit_chips,
        training_target: false,
        home_dir,
        db_path,
        model_path,
        chips_dir,
        driver_path,
    }
}

struct BrowserDriverGuard {
    listing: Option<browser_tables::ListingRoute>,
    child: Child,
    stdin: Option<ChildStdin>,
    stdout: BufReader<ChildStdout>,
}

impl BrowserDriverGuard {
    fn spawn(driver_path: &Path) -> Result<Self, String> {
        if !driver_path.exists() {
            return Err(format!(
                "browser driver not found at {}",
                driver_path.display()
            ));
        }
        let backend_pref = env::var("NN_BROWSER_BACKEND").unwrap_or_default();
        let use_ego = backend_pref == "ego-browser" || backend_pref != "http-viewport" && Command::new("ego-browser")
            .arg("--version")
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map(|st| st.success())
            .unwrap_or(false);
        let mut cmd = {
            let node_bin = env::var("NN_NODE_BIN").ok().filter(|v| !v.trim().is_empty()).unwrap_or_else(|| {
                if Path::new("/opt/homebrew/bin/node").exists() {
                    "/opt/homebrew/bin/node".to_string()
                } else if Path::new("/usr/local/bin/node").exists() {
                    "/usr/local/bin/node".to_string()
                } else {
                    "node".to_string()
                }
            });
            let mut c = Command::new(&node_bin);
            if use_ego {
                c.env("NN_BROWSER_BACKEND", "ego-browser");
            }
            c.arg(driver_path);
            c
        };
        cmd
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit());
        let mut child = cmd
            .spawn()
            .map_err(|e| format!("failed to spawn node {}: {}", driver_path.display(), e))?;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| "failed to open driver stdin".to_string())?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "failed to open driver stdout".to_string())?;
        Ok(Self {
            listing: None,
            child,
            stdin: Some(stdin),
            stdout: BufReader::new(stdout),
        })
    }

    fn request(&mut self, payload_line: &str) -> Result<JsonVal, String> {
        let stdin = self
            .stdin
            .as_mut()
            .ok_or_else(|| "driver stdin already closed".to_string())?;
        stdin
            .write_all(payload_line.as_bytes())
            .and_then(|_| stdin.write_all(b"\n"))
            .and_then(|_| stdin.flush())
            .map_err(|e| format!("driver write failed: {}", e))?;

        let mut line = String::new();
        loop {
            line.clear();
            let n = self
                .stdout
                .read_line(&mut line)
                .map_err(|e| format!("driver read failed: {}", e))?;
            if n == 0 {
                return Err("driver closed stdout unexpectedly (EOF)".to_string());
            }
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            if let Ok(mut val) = parse_json(trimmed) {
                if let Some(route) = &self.listing {
                    project_listing(route, payload_line, &mut val)?;
                }
                return Ok(val);
            }
        }
    }
}

// Wire projection: the PDP classifies the fresh observation, then the existing
// extraction ledger verifies and persists the same projected witnesses.
fn project_listing(route: &browser_tables::ListingRoute, request: &str, reply: &mut JsonVal) -> Result<(), String> {
    let JsonVal::Obj(reply) = reply else { return Ok(()) };
    let mut items = Vec::new();
    if let Some(JsonVal::Obj(frame)) = reply.get_mut("frame") {
        let page = frame.remove("listingPage");
        let blocked = browser_tables::LISTING_BLOCKERS.iter()
            .any(|key| frame.get(*key).and_then(JsonVal::as_bool) != Some(false));
        if let Some(JsonVal::Arr(rows)) = frame.get_mut("elements") {
            for row in rows {
                let exposed = row.field_str("exposureState") == Some("exposed")
                    && row.field_str("surfaceKind") == Some("control");
                let label = row.field_str("visibleLabel").unwrap_or("").to_owned();
                let JsonVal::Obj(row) = row else { continue };
                let href = row.remove("observedHref");
                row.insert("itemKey".into(), JsonVal::Str(String::new()));
                row.insert("itemFieldsJson".into(), JsonVal::Str("{}".into()));
                if let Some(key) = route.identity(page.as_ref().and_then(JsonVal::as_str), blocked,
                    exposed, href.as_ref().and_then(JsonVal::as_str))? {
                    let fields = json!({"key":key,"label":label}).to_string();
                    row.insert("surfaceKind".into(), JsonVal::Str("item".into()));
                    row.insert("itemKey".into(), JsonVal::Str(key.into()));
                    row.insert("itemFieldsJson".into(), JsonVal::Str(fields.clone()));
                    items.push(JsonVal::Obj(HashMap::from([
                        ("itemKey".into(), JsonVal::Str(key.into())),
                        ("fieldsJson".into(), JsonVal::Str(fields)),
                    ])));
                }
            }
        }
    }
    let cmd = parse_json(request).map_err(|_| "invalid listing request")?;
    if cmd.field_str("op") == Some("EXTRACT_VIEWPORT_BATCH")
        && reply.get("actuationStatus").and_then(JsonVal::as_str) == Some("executed") {
        reply.insert("extractedItems".into(), JsonVal::Arr(items));
    }
    Ok(())
}

impl Drop for BrowserDriverGuard {
    fn drop(&mut self) {
        if let Some(mut stdin) = self.stdin.take() {
            let _ = stdin.write_all(b"{\"cmd\":\"CLOSE\"}\n");
            let _ = stdin.flush();
            drop(stdin);
        }
        for _ in 0..125 {
            if let Ok(Some(_)) = self.child.try_wait() {
                return;
            }
            thread::sleep(Duration::from_millis(40));
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

#[derive(Clone, Debug)]
struct CruiseSpec {
    cards: usize,
    drill_top: usize,
    filter: String,
    max_slides: usize,
    comments_top: usize,
}

#[derive(Clone, Debug)]
struct AuthorizedAttachment {
    id: String,
    path: String,
    size_bytes: u64,
}

#[derive(Clone, Debug, Default)]
struct ConditionLifecycleMeta {
    slot_role: Option<browser_tables::SlotRole>,
    already_satisfied_text: Option<String>,
    repair_value: Option<String>,
    sustained_witness: bool,
    confirmed_text: Option<String>,
    wait_for_enabled: bool,
    max_armed_waits: i64,
    attachment_id: Option<String>,
    require_artifact_bytes: bool,
}

#[derive(Clone, Debug)]
struct ParsedGoalSpec {
    max_chars: i64,
    recovery_ms: Option<u64>,
    status_condition: Option<StatusCondition>,
    kinematics_mode: String,
    pacing_override: Option<browser_tables::PacingProfile>,
    explicit_profile_tier: Option<String>,
    resume_token: Option<String>,
    initial_scroll_y: f64,
    cruise_spec: Option<CruiseSpec>,
    idempotent_anchor: Option<String>,
    prefer_card_style: Option<String>,
    require_zero_validation_errors: bool,
    require_fresh_results_after_filter: bool,
    authorized_attachments: HashMap<String, AuthorizedAttachment>,
    cond_meta: HashMap<String, ConditionLifecycleMeta>,
    profile_id: String,
    url: String,
    source_family: String,
    layout_family_hash: String,
    split_bucket: String,
    goal_kind: String,
    max_steps: i64,
    follow_next_page: bool,
    load_more: bool,
    stop_before_pay: bool,
    allow_nav_back: bool,
    submit_on_enter: bool,
    conditions: Vec<LedgerCondition>,
    raw_json: String,
}

impl ElementProperty {
    fn lookup(property: &str) -> Option<&'static Self> {
        ELEMENT_PROPERTIES.iter().find(|row| row.property==property)
    }

    fn message(&self, name: Option<&str>) -> String {
        let binding = name.map(|v| format!(r#","name":{}"#,escape_json_str(v))).unwrap_or_default();
        let parameter = self.attribute.map(|v| format!(r#","attribute":{}"#,escape_json_str(v))).unwrap_or_default();
        format!(r#"{{"property":{},"operation":{},"selector":{}{}{}}}"#,
            escape_json_str(self.property),escape_json_str(self.operation),escape_json_str(self.selector),
            parameter,binding)
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Hash)]
enum FactKey {
    Status(String),
    Property(String, &'static ElementProperty),
}

impl FactKey {
    fn request(&self) -> String {
        match self {
            Self::Status(name) => escape_json_str(name),
            Self::Property(name, row) => row.message(Some(name)),
        }
    }
}

#[derive(Clone, Debug)]
enum StatusExpr {
    Equals(FactKey, String),
    And(Vec<Self>),
    Or(Vec<Self>),
    Not(Box<Self>),
}

impl StatusExpr {
    fn parse(v: &JsonVal, names: &mut Vec<FactKey>) -> Result<Self, String> {
        let invalid = "invalid status expression";
        let size = v.as_obj().ok_or(invalid)?.len();
        let leaf = if let Some(name) = v.field_str("element") {
            let row = v.field_str("property").and_then(ElementProperty::lookup).ok_or(invalid)?;
            if size!=3 || name.trim().is_empty() {
                return Err(invalid.into());
            }
            Some((FactKey::Property(name.into(),row),v.field_bool("equals").ok_or(invalid)?.to_string()))
        } else if size!=2 { return Err(invalid.into()); }
        else if let Some(name) = v.field_str("status") {
            let value = v.field_str("equals").ok_or(invalid)?.trim();
            if name.trim().is_empty() || value.is_empty() { return Err(invalid.into()); }
            Some((FactKey::Status(name.into()),value.into()))
        } else { None };
        if let Some((key,value)) = leaf {
            if !names.contains(&key) { names.push(key.clone()); }
            return Ok(Self::Equals(key,value));
        }
        let args = v.field("args").and_then(|a| a.as_arr()).ok_or(invalid)?;
        match (v.field_str("op"), args.len()) {
            (Some("NOT"), 1) => Ok(Self::Not(Box::new(Self::parse(&args[0], names)?))),
            (Some(op @ ("AND" | "OR")), 2..) => {
                let children = args.iter().map(|x| Self::parse(x, names)).collect::<Result<_,_>>()?;
                Ok(if op == "AND" { Self::And(children) } else { Self::Or(children) })
            }
            _ => Err(invalid.into()),
        }
    }

    fn evaluate(&self, facts: &HashMap<FactKey, Option<String>>) -> Truth {
        match self {
            Self::Equals(name, expected) => match facts.get(name) {
                Some(Some(actual)) if actual == expected => Truth::True,
                Some(Some(_)) => Truth::False,
                _ => Truth::Unknown,
            },
            Self::And(args) => args.iter().map(|a| a.evaluate(facts)).min().unwrap(),
            Self::Or(args) => args.iter().map(|a| a.evaluate(facts)).max().unwrap(),
            Self::Not(arg) => arg.evaluate(facts).invert(),
        }
    }
}

#[test]
fn three_valued_status_tables() {
    use StatusExpr::*;
    use Truth::*;
    let values = [True, False, Unknown];
    let and = [[True,False,Unknown],[False,False,False],[Unknown,False,Unknown]];
    let or = [[True,True,True],[True,False,Unknown],[True,Unknown,Unknown]];
    let key = |name: &str| FactKey::Status(name.into());
    let leaf = |name: &str| Equals(key(name), "yes".into());
    let inputs = [Some(String::from("yes")), Some(String::from("no")), None];
    for (i, x) in inputs.iter().enumerate() {
        for (j, y) in inputs.iter().enumerate() {
            let facts = HashMap::from([(key("x"), x.clone()), (key("y"), y.clone())]);
            assert_eq!(leaf("x").evaluate(&facts), values[i]);
            assert_eq!(And(vec![leaf("x"),leaf("y")]).evaluate(&facts), and[i][j]);
            assert_eq!(Or(vec![leaf("x"),leaf("y")]).evaluate(&facts), or[i][j]);
            assert_eq!(Not(Box::new(leaf("x"))).evaluate(&facts), [False,True,Unknown][i]);
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
struct RelationRequest {
    row: &'static ElementRelation,
    anchor: String,
}

impl ElementRelation {
    fn message(&self, anchor: Option<&str>) -> String {
        let binding=anchor.map(|s|format!(r#","anchor":{}"#,escape_json_str(s))).unwrap_or_default();
        format!(r#"{{"kind":{},"operation":{}{}}}"#,escape_json_str(self.kind),escape_json_str(self.operation),binding)
    }
}

impl RelationRequest {
    fn parse(v: &JsonVal) -> Option<Self> {
        let kind=v.field_str("kind")?;
        let row=ELEMENT_RELATIONS.iter().find(|r|r.kind==kind)?;
        let anchor=v.field_str("anchor").filter(|a|!a.trim().is_empty())?.to_owned();
        Some(Self{row,anchor})
    }
}

#[derive(Clone, Debug)]
enum StatusCondition {
    Trigger { baseline: &'static str, anchor: String, source: Option<String>, after: u64, timeout: u64 },
    Expression(StatusExpr, Vec<FactKey>, Option<RelationRequest>),
    Current(String),
    When { from: String, to: Option<String> },
    Until { to: String, max_waits: i64 },
}

impl StatusCondition {
    fn driver_target(&self) -> String {
        match self {
            Self::Trigger { baseline, anchor, source, after, timeout } => format!(
                r#"{{"baseline":"{}","anchor":{},"source":{},"afterMs":{},"timeoutMs":{}}}"#,
                baseline,escape_json_str(anchor),source.as_deref().map(escape_json_str).unwrap_or_else(||"null".into()),after,timeout),
            Self::Expression(_, names, relation) => {
                let scope=relation.as_ref().map(|r|format!(r#","relation":{}"#,
                    r.row.message(Some(&r.anchor)))).unwrap_or_default();
                format!(r#"{{"names":[{}]{}}}"#,
                    names.iter().map(FactKey::request).collect::<Vec<_>>().join(","),scope)
            }
            Self::When { to: None, .. } => r#"{"removed":true}"#.to_string(),
            Self::Current(to) | Self::When { to: Some(to), .. } | Self::Until { to, .. } => escape_json_str(to),
        }
    }

    fn parse(goal: &JsonVal, conditions: &[LedgerCondition]) -> Result<Option<Self>, String> {
        let (spec, mode) = match (goal.field("statusCondition"), goal.field("whenAppears")) {
            (None, None) => return Ok(None),
            (Some(_), Some(_)) => return Err("duplicate status condition".into()),
            (Some(v), None) => (v, v.field_str("mode").unwrap_or("")),
            (None, Some(v)) if v.field("mode").is_none() => (v, "WHEN"),
            _ => return Err("whenAppears only accepts from and to".into()),
        };
        let fields = spec.as_obj().ok_or("status condition must be an object")?;
        if conditions.len() != 2 ||
            conditions[0].cond_kind != "click_target" || conditions[1].cond_kind != "reach_text" ||
            conditions.iter().any(|c| !c.required || c.target_count != 1 || c.expected_value.trim().is_empty()) {
            return Err("status condition requires click_target then reach_text".into());
        }
        let text = |key| spec.field_str(key).map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned)
            .ok_or_else(|| format!("missing status condition {}", key));
        let allowed = |keys: &[&str]| fields.keys().all(|k| keys.contains(&k.as_str()));
        let rule = match mode {
            "IF" if spec.field("expr").is_some() && allowed(&["mode","expr","relation"]) => {
                let relation=if let Some(v)=spec.field("relation") {
                    if goal.field("containerFilter").is_some() || v.as_obj().map(|o|o.len())!=Some(2) {
                        return Err("invalid or competing relation fields".into());
                    }
                    Some(RelationRequest::parse(v).ok_or("invalid element relation")?)
                } else { None };
                let mut names = Vec::new();
                Self::Expression(StatusExpr::parse(spec.field("expr").unwrap(), &mut names)?, names,relation)
            }
            "IF" if allowed(&["mode","to"]) => Self::Current(text("to")?),
            "WHEN" if fields.contains_key("mode") && allowed(&["mode","event","anchor","source","afterMs","timeoutMs"]) => {
                let baseline=browser_tables::TRIGGER_BASELINES.iter()
                    .find(|(event,_)|Some(*event)==spec.field_str("event"))
                    .ok_or("unknown trigger event")?.1;
                let duration=|key| spec.field_f64(key).filter(|n|n.fract()==0.0 && *n>=0.0 &&
                    *n<=browser_tables::MAX_TRIGGER_MS as f64).map(|n|n as u64).ok_or("invalid trigger duration");
                let timeout=duration("timeoutMs")?;
                let after=if fields.contains_key("afterMs") {duration("afterMs")?} else {0};
                if after>=timeout || (baseline=="enabled" && after==0) || goal.field("containerFilter").is_some()
                    || goal.field("searchResults").is_some() || goal.field_bool("stopBeforePay")==Some(false) {
                    return Err("invalid trigger window or competing target".into());
                }
                let source=match (baseline,fields.contains_key("source")) {
                    ("statusAbsent",_) => Some(text("source")?),
                    (_,true) => return Err("unexpected trigger source".into()),
                    _ => None,
                };
                Self::Trigger {baseline,anchor:text("anchor")?,source,after,timeout}
            }
            "WHEN" if allowed(&["mode","from","to"]) => {
                let (from,to) = (text("from")?,text("to")?);
                if from == to { return Err("WHEN requires distinct from and to".into()); }
                Self::When { from, to: Some(to) }
            }
            "WHEN" if fields.contains_key("mode") && allowed(&["mode","from","event"]) &&
                spec.field_str("event") == Some("removed") => Self::When { from: text("from")?, to: None },
            "UNTIL" if allowed(&["mode","to","maxWaits"]) => {
                let max_waits = spec.field_f64("maxWaits").filter(|n| n.fract() == 0.0 &&
                    *n >= 1.0 && *n <= browser_tables::MAX_CONSECUTIVE_WAITS as f64)
                    .ok_or("UNTIL requires an integer maxWaits within the consecutive wait cap")?;
                Self::Until { to: text("to")?, max_waits: max_waits as i64 }
            }
            _ => return Err("invalid status condition mode or fields".into()),
        };
        Ok(Some(rule))
    }
}

fn parse_goal_spec(raw: &str) -> Result<ParsedGoalSpec, String> {
    let val = parse_json(raw).map_err(|_| "BrowserGoalSpec is not valid JSON".to_string())?;
    let profile_id = val
        .field_str("profileId")
        .or_else(|| val.field_str("profile_id"))
        .unwrap_or("")
        .to_string();
    let url = val.field_str("url").unwrap_or("").trim().to_string();
    if url.is_empty() {
        return Err("BrowserGoalSpec requires a non-empty 'url' field".to_string());
    }
    let (source_family, layout_family_hash, split_bucket) = classify_goal_layout_bucket(
        &url,
        val.field_str("sourceFamily")
            .or_else(|| val.field_str("source_family")),
        val.field_str("splitBucket")
            .or_else(|| val.field_str("split_bucket")),
    );
    let goal_kind = val
        .field_str("goalKind")
        .or_else(|| val.field_str("goal_kind"))
        .unwrap_or("browser_goal")
        .to_string();
    let read = goal_kind == "page_read";
    let max_chars = val.field_i64("maxChars").unwrap_or(12000);
    if read && (!safe_http_url(&url) || !(1..=60000).contains(&max_chars)
        || val.field("riskRecovery").is_some() || val.field("searchResults").is_some()) {
        return Err("invalid page_read URL, options or maxChars".into());
    }
    let follow_next_page = val.field_bool("followNextPage") == Some(true);
    let load_more = val.field_bool("loadMore") == Some(true);
    if load_more && (goal_kind != "web_search" || follow_next_page) {
        return Err("loadMore requires web_search without followNextPage".into());
    }
    if follow_next_page && profile_id != "media-default" && goal_kind != "web_search" {
        return Err("followNextPage requires a media or web search".into());
    }
    let is_cruise = goal_kind == "feed_cruise";
    let step_cap = if follow_next_page {
        browser_tables::MAX_PAGED_SEARCH_STEPS
    } else if is_cruise {
        browser_tables::MAX_FEED_CRUISE_STEPS
    } else {
        200
    };
    let default_steps = if is_cruise { 96 } else { DEFAULT_MAX_STEPS };
    let max_steps = val
        .field_i64("maxSteps")
        .or_else(|| val.field_i64("max_steps"))
        .unwrap_or(default_steps)
        .clamp(1, step_cap);
    let stop_before_pay = read || is_cruise || val.field_bool("stopBeforePay").unwrap_or(true);
    let allow_nav_back = val.field_bool("allowNavBack").unwrap_or(is_cruise);
    let submit_on_enter = val.field_bool("submitOnEnter").unwrap_or(false);

    let mut authorized_attachments: HashMap<String, AuthorizedAttachment> = HashMap::new();
    if let Some(att_arr) = val.field("authorizedAttachments").and_then(|v| v.as_arr()) {
        for a in att_arr {
            let aid = a.field_str("id").map(str::trim).filter(|s| !s.is_empty())
                .ok_or_else(|| "authorizedAttachments entry requires non-empty 'id'".to_string())?;
            let raw_p = a.field_str("path").map(str::trim).filter(|s| !s.is_empty())
                .ok_or_else(|| "authorizedAttachments entry requires non-empty 'path'".to_string())?;
            if raw_p.contains("..") {
                return Err("authorizedAttachments path must not contain '..' traversal".into());
            }
            let canon = fs::canonicalize(raw_p)
                .map_err(|_| format!("ATTACHMENT_FILE_MISSING: '{}'", raw_p))?;
            let canon_str = canon.to_string_lossy().to_string();
            for forbidden_seg in ["/.ssh/", "/.gnupg/", "/.aws/", "/etc/", "vault.json"] {
                if canon_str.contains(forbidden_seg) {
                    return Err("UNAUTHORIZED_ATTACHMENT: sensitive host file is forbidden".into());
                }
            }
            let meta = fs::metadata(&canon)
                .map_err(|_| format!("ATTACHMENT_FILE_MISSING: '{}'", raw_p))?;
            if !meta.is_file() {
                return Err("UNAUTHORIZED_ATTACHMENT: path must be a regular file".into());
            }
            authorized_attachments.insert(
                aid.to_string(),
                AuthorizedAttachment {
                    id: aid.to_string(),
                    path: canon_str,
                    size_bytes: meta.len(),
                },
            );
        }
    }

    let mut conditions = Vec::new();
    let mut condition_ids = HashSet::new();
    let mut cond_meta: HashMap<String, ConditionLifecycleMeta> = HashMap::new();
    if let Some(arr) = val.field("conditions").and_then(|v| v.as_arr()) {
        for (idx, c) in arr.iter().enumerate() {
            let cond_id = c
                .field_str("id")
                .filter(|s| !s.trim().is_empty())
                .map(|s| s.to_string())
                .unwrap_or_else(|| format!("cond_{}", idx + 1));
            if !condition_ids.insert(cond_id.clone()) {
                return Err(format!("duplicate condition id: {}", cond_id));
            }
            let cond_kind = c
                .field_str("kind")
                .unwrap_or("reach_text")
                .to_string();
            let slot_name = c.field_str("slotName").unwrap_or("").to_string();
            let expected_value = c.field_str("expectedValue").unwrap_or("").to_string();
            let slot_role = match c.field_str("slotRole") {
                None => None,
                Some(raw_role) => {
                    let parsed_role = browser_tables::SlotRole::from_str(raw_role)
                        .ok_or_else(|| format!("unknown slotRole '{}'", raw_role))?;
                    let spec = browser_tables::lookup_slot_role_spec(parsed_role)?;
                    if spec.requires_vault_mask && !browser_tables::is_vault_handle(&expected_value) {
                        return Err(format!(
                            "slotRole '{}' requires an opaque vault:// handle",
                            spec.role_id
                        ));
                    }
                    if spec.requires_attachment_whitelist && c.field_str("attachmentId").is_none() {
                        return Err("slotRole 'attachment_trigger' requires an authorized attachmentId".into());
                    }
                    Some(parsed_role)
                }
            };
            if cond_kind == "fill_slot"
                && browser_tables::is_secret_slot_name(&slot_name)
                && !browser_tables::is_vault_handle(&expected_value)
            {
                return Err(format!(
                    "secret slot '{}' requires an opaque vault:// handle; plaintext credentials are forbidden",
                    slot_name
                ));
            }
            let attachment_id = c
                .field_str("attachmentId")
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            if let Some(ref aid) = attachment_id {
                if !authorized_attachments.contains_key(aid) {
                    return Err(format!(
                        "UNAUTHORIZED_ATTACHMENT: attachmentId '{}' is not in authorizedAttachments whitelist",
                        aid
                    ));
                }
            }
            let repair_value = c
                .field_str("repairValue")
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            if let Some(ref rv) = repair_value {
                if browser_tables::is_secret_slot_name(&slot_name) && !browser_tables::is_vault_handle(rv) {
                    return Err("secret slot repairValue requires an opaque vault:// handle".into());
                }
            }
            let max_armed_waits = c
                .field_i64("maxArmedWaits")
                .unwrap_or(8)
                .clamp(1, browser_tables::MAX_ARMED_EDGE_WAITS);
            cond_meta.insert(
                cond_id.clone(),
                ConditionLifecycleMeta {
                    slot_role,
                    already_satisfied_text: c
                        .field_str("alreadySatisfiedText")
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string),
                    repair_value,
                    sustained_witness: c.field_bool("sustained") == Some(true),
                    confirmed_text: c
                        .field_str("confirmedText")
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string),
                    wait_for_enabled: c.field_bool("waitForEnabled") == Some(true),
                    max_armed_waits,
                    attachment_id,
                    require_artifact_bytes: c.field_bool("requireArtifact") == Some(true),
                },
            );
            let target_count = if read {
                c.field_i64("targetCount").unwrap_or(60)
            } else if cond_kind == "await_stream" {
                c.field_i64("targetCount").unwrap_or(1).max(0)
            } else {
                c.field_i64("targetCount").unwrap_or(1).max(1)
            };
            let required = c.field_bool("required").unwrap_or(true);
            conditions.push(LedgerCondition {
                cond_id,
                cond_kind,
                slot_name,
                expected_value,
                target_count,
                current_count: 0,
                required,
                status: "pending".to_string(),
                evidence: String::new(),
            });
        }
    }
    if read && (conditions.len()!=1 || conditions[0].cond_kind!="extract_items"
        || !conditions[0].required || !(1..=200).contains(&conditions[0].target_count)) {
        return Err("page_read requires one extract_items condition (1..200)".into());
    }
    if conditions.is_empty() {
        return Err("BrowserGoalSpec requires at least one entry in 'conditions'".to_string());
    }

    let recovery_ms = if let Some(spec) = val.field("riskRecovery") {
        if spec.as_obj().map(|o| o.len()) != Some(2) ||
            spec.field_str("anchor").map_or(true, |s| s.trim().is_empty()) {
            return Err("riskRecovery requires anchor and timeoutMs".into());
        }
        Some(spec.field_f64("timeoutMs").filter(|n| n.fract()==0.0 &&
            *n >= 1000.0 && *n <= RECOVERY_MAX_MS as f64)
            .ok_or("invalid riskRecovery timeoutMs")? as u64)
    } else { None };
    if matches!(goal_kind.as_str(), "page_read" | "feed_cruise") && val.field_bool("ssrfGuard") == Some(true) {
        if check_safe_read_url(&url, val.field_bool("allowLoopbackFixture") == Some(true)).is_err() {
            return Err("unsafe URL blocked by SSRF guard".into());
        }
    }
    let cruise_spec = if is_cruise {
        let cs = val.field("cruiseSpec");
        let cards = cs.and_then(|v| v.field_i64("cards")).unwrap_or(6);
        let drill_top = cs.and_then(|v| v.field_i64("drillTop")).unwrap_or(2);
        let max_slides = cs.and_then(|v| v.field_i64("maxSlides")).unwrap_or(4);
        let comments_top = cs.and_then(|v| v.field_i64("commentsTop")).unwrap_or(5);
        if !(1..=50).contains(&cards)
            || !(0..=10).contains(&drill_top)
            || !(1..=12).contains(&max_slides)
            || !(0..=20).contains(&comments_top)
        {
            return Err("invalid feed_cruise bounds in cruiseSpec".into());
        }
        let filter = cs
            .and_then(|v| v.field_str("filter"))
            .unwrap_or("")
            .trim()
            .to_string();
        Some(CruiseSpec {
            cards: cards as usize,
            drill_top: drill_top as usize,
            filter,
            max_slides: max_slides as usize,
            comments_top: comments_top as usize,
        })
    } else {
        None
    };
    let kinematics_mode = match val.field_str("kinematicsMode") {
        None | Some("auto") => "auto".to_string(),
        Some(m @ ("human_realtime" | "fixture_fast")) => m.to_string(),
        Some(_) => return Err("invalid kinematicsMode (expected auto, human_realtime, or fixture_fast)".into()),
    };
    let pacing_override = match val.field_str("pacingProfile") {
        None => None,
        Some(raw_p) => Some(
            browser_tables::PacingProfile::from_str(raw_p)
                .ok_or_else(|| "invalid pacingProfile".to_string())?,
        ),
    };
    let explicit_profile_tier = val.field_str("profileTier").map(str::to_string);
    let resume_token = val
        .field_str("resumeToken")
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let initial_scroll_y = val.field_f64("initialScrollY").unwrap_or(0.0).max(0.0);
    let idempotent_anchor = val
        .field_str("idempotentAnchor")
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let require_zero_validation_errors = val.field_bool("requireZeroValidationErrors") == Some(true);
    let require_fresh_results_after_filter = val.field_bool("requireFreshResultsAfterFilter") == Some(true);
    Ok(ParsedGoalSpec {
        max_chars,
        recovery_ms,
        status_condition: StatusCondition::parse(&val, &conditions)?,
        kinematics_mode,
        pacing_override,
        explicit_profile_tier,
        resume_token,
        initial_scroll_y,
        cruise_spec,
        idempotent_anchor,
        prefer_card_style: val
            .field_str("preferCardStyle")
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string),
        require_zero_validation_errors,
        require_fresh_results_after_filter,
        authorized_attachments,
        cond_meta,
        profile_id,
        url,
        source_family,
        layout_family_hash,
        split_bucket,
        goal_kind,
        max_steps,
        follow_next_page,
        load_more,
        stop_before_pay,
        allow_nav_back,
        submit_on_enter,
        conditions,
        raw_json: raw.to_string(),
    })
}

struct RecoveryWitness {
    doc: String,
    count: i64,
    same_site: bool,
    foreground: bool,
    revision: i64,
    observed_ms: i64,
}

impl RecoveryWitness {
    fn json(&self) -> String {
        format!(r#"{{"documentId":{},"count":{},"sameSite":{},"foreground":{},"revision":{},"observedMs":{}}}"#,
            escape_json_str(&self.doc),self.count,self.same_site,self.foreground,self.revision,self.observed_ms)
    }
}

struct ParsedDriverFrame {
    navigation: Option<(String, String, String)>,
    recovery: Option<RecoveryWitness>,
    edge: Option<EdgeObservation>,
    frame: FrameSnapshot,
    elements: Vec<ElementSnapshot>,
    visible_texts: Vec<String>,
    modal_texts: Vec<String>,
    has_foreground_text: bool,
    validation_error_count: i64,
    has_error_alert: bool,
    stream_active: bool,
    stream_progress: i64,
}

struct EdgeObservation {
    source_key: Option<String>,
    elapsed_ms: Option<u64>,
    relation: Option<RelationRequest>,
    binding: String,
    facts: Option<HashMap<FactKey, Option<String>>>,
    binding_conflict: bool,
    value: Option<String>,
    target: String,
    busy: bool,
    available: bool,
}

impl EdgeObservation {
    fn parse(v: &JsonVal, elements: &[ElementSnapshot], frame: &JsonVal) -> Option<Self> {
        let target=v.field_str("target").filter(|s|!s.is_empty())?;
        let relation=if let Some(witness)=v.field("relation") {
            let request=RelationRequest::parse(witness)?;
            let anchor=witness.field_str("anchorKey")?;
            let owner=witness.field_str("ownerKey").filter(|s|!s.is_empty())?;
            if anchor==target || witness.field_str("operation")?!=request.row.operation { return None; }
            // The echoed request alone cannot identify which node actually bore this label.
            let mut anchors=frame.field("elements")?.as_arr()?.iter().filter(|e|
                e.field_str("exposureState")==Some("exposed") &&
                e.field_str("ariaLabel")==Some(request.anchor.as_str()));
            if anchors.next()?.field_str("elemKey")?!=anchor || anchors.next().is_some() { return None; }
            for key in [anchor,target] {
                let el=elements.iter().find(|e|e.elem_key==key)?;
                if el.container_elem_key!=owner || el.exposure_state!="exposed" { return None; }
            }
            for fact in v.field("facts")?.as_arr()? {
                if fact.field_str("state")!=Some("known") { continue; }
                let key=fact.field_str("key")?;
                let el=elements.iter().find(|e|e.elem_key==key)?;
                if key==target || el.container_elem_key!=owner || el.exposure_state!="exposed" { return None; }
            }
            Some(request)
        } else { None };
        let mut binding_conflict = false;
        let facts = if let Some(rows) = v.field("facts") {
            if v.field("removed").is_some() || v.field("value").is_some() { return None; }
            let mut facts = HashMap::new();
            for row in rows.as_arr()? {
                let name = row.field_str("name")?;
                let key = match row.field("property") {
                    Some(p) => FactKey::Property(name.into(),ElementProperty::lookup(p.as_str()?)?),
                    None => FactKey::Status(name.into()),
                };
                let value = match row.field_str("state")? {
                    "known" => {
                        row.field_str("key").filter(|k| !k.is_empty())?;
                        Some(match &key {
                            FactKey::Status(_) => row.field_str("value").filter(|s| !s.trim().is_empty())?.into(),
                            FactKey::Property(_,_) => row.field_bool("value")?.to_string(),
                        })
                    }
                    "unknown" if row.field("value").is_none() => None,
                    "conflict" if row.field("value").is_none() => {
                        binding_conflict = true;
                        None
                    }
                    _ => return None,
                };
                if facts.insert(key, value).is_some() { return None; }
            }
            Some(facts)
        } else { None };
        Some(Self {
            source_key:v.field_str("sourceKey").map(str::to_owned),
            elapsed_ms:v.field_i64("elapsedMs").and_then(|n|u64::try_from(n).ok()),
            binding: v.field_str("binding").filter(|s| !s.is_empty())?.into(),
            value: match (v.field_bool("removed"), v.field_str("value")) {
                (None, None) if facts.is_some() => None,
                (Some(true), None) => None,
                (None | Some(false), Some(s)) if !s.is_empty() => Some(s.into()),
                _ => return None,
            },
            facts, binding_conflict,
            target: target.into(),
            relation,
            busy: v.field_bool("busy")?,
            available: v.field_bool("available")?,
        })
    }
}

fn status_decision(rule: &StatusCondition, first: Option<&EdgeObservation>, current: Option<&EdgeObservation>,
                   waits: i64, attempted: bool, expired: bool, proof_seen: bool) -> browser_tables::StatusDecision {
    use browser_tables::StatusDecision::*;
    if expired { return Expired; }
    if attempted { return NoProof; }
    if proof_seen { return Preexisting; }
    let Some(now) = current else { return Unknown };
    if now.facts.is_some() != matches!(rule, StatusCondition::Expression(..)) { return Unknown; }
    if waits > 0 && first.map(|e| &e.binding) != Some(&now.binding) { return Unknown; }
    match rule {
        StatusCondition::Trigger {baseline,after,timeout,..} => {
            let Some(elapsed)=now.elapsed_ms else {return Unknown};
            if elapsed>=*timeout {return Timeout;}
            if waits==0 {
                return if now.value.as_deref()==Some(*baseline) {Wait} else {Unchanged};
            }
            if elapsed<*after || now.value.as_deref()!=Some("enabled") || now.busy {return Unknown;}
        }
        StatusCondition::Expression(expr, names, relation) => {
            if &now.relation!=relation { return Unknown; }
            let Some(facts) = &now.facts else { return Unknown };
            if facts.len() != names.len() || names.iter().any(|n| !facts.contains_key(n)) { return Unknown; }
            match expr.evaluate(facts) {
                Truth::False => return Mismatch,
                Truth::Unknown => return Unknown,
                Truth::True if now.busy || now.binding_conflict => return Unknown,
                Truth::True => {}
            }
        }
        StatusCondition::When { from, to } => {
            if waits == 0 {
                if now.value == *to { return Unchanged; }
                return if now.busy && now.value.as_ref() == Some(from) { Wait } else { Unknown };
            }
            if now.busy { return Unknown; }
            if now.value != *to { return Unchanged; }
        }
        StatusCondition::Current(to) => {
            if now.value.as_ref() != Some(to) { return Mismatch; }
            if now.busy { return Unknown; }
        }
        StatusCondition::Until { to, max_waits } => {
            if now.busy || now.value.as_ref() != Some(to) {
                if !now.busy { return NoSource; }
                if waits >= *max_waits { return Limit; }
                return Wait;
            }
        }
    }
    if !now.available { return Blocked; }
    Click
}

fn parse_driver_frame(frame_val: &JsonVal) -> Result<ParsedDriverFrame, String> {
    let doc_epoch = frame_val.field_i64("docEpoch").unwrap_or(1);
    let frame_rev = frame_val.field_i64("frameRev").unwrap_or(1);
    let dimension = |key| frame_val.field_f64(key).filter(|v| v.is_finite() && *v > 0.0)
        .ok_or_else(|| format!("invalid viewport {key}"));
    let vw = dimension("vw")?;
    let vh = dimension("vh")?;
    frame_val.field("elements").and_then(|v| v.as_arr()).ok_or("missing viewport elements")?;
    let scroll_x = frame_val.field_f64("scrollX").unwrap_or(0.0);
    let scroll_y = frame_val.field_f64("scrollY").unwrap_or(0.0);
    let max_scroll_y = frame_val.field_f64("maxScrollY").unwrap_or(0.0).max(0.0);
    let active_elem_key = frame_val.field_str("activeElemKey").unwrap_or("").to_string();
    let active_editable = frame_val.field_bool("activeEditable").unwrap_or(false);
    let has_blocking_modal = frame_val.field_bool("hasBlockingModal").unwrap_or(false);
    let has_auth_barrier = frame_val.field_bool("hasAuthBarrier").unwrap_or(false);
    let has_captcha_barrier = frame_val.field_bool("hasCaptchaBarrier").unwrap_or(false);
    let has_payment_barrier = frame_val.field_bool("hasPaymentBarrier").unwrap_or(false);
    let visual_loading = frame_val.field_bool("visualLoading").unwrap_or(false);
    let inflight_mutations = frame_val.field_i64("inflightMutations").unwrap_or(0);
    let unassessed_blocking_gap = frame_val
        .field_bool("unassessedBlockingGap")
        .unwrap_or(false);

    let (unassessed_count, unassessed_json) =
        if let Some(arr) = frame_val.field("unassessedRegions").and_then(|v| v.as_arr()) {
            let items: Vec<String> = arr
                .iter()
                .map(|r| {
                    let kind = r.field_str("kind").unwrap_or("unknown_surface");
                    let reason = r.field_str("reason").unwrap_or("unassessed");
                    format!(
                        "{{\"kind\":{},\"reason\":{}}}",
                        escape_json_str(kind),
                        escape_json_str(reason)
                    )
                })
                .collect();
            (arr.len() as i64, format!("[{}]", items.join(",")))
        } else {
            (0, "[]".to_string())
        };

    let mut visible_texts = Vec::new();
    if let Some(t_arr) = frame_val.field("visibleTexts").and_then(|v| v.as_arr()) {
        for tv in t_arr {
            if let Some(s) = tv.as_str() {
                if !s.trim().is_empty() {
                    visible_texts.push(s.to_string());
                }
            }
        }
    }

    let mut elements = Vec::new();
    if let Some(e_arr) = frame_val.field("elements").and_then(|v| v.as_arr()) {
        for ev in e_arr {
            let clipped_x = ev.field_f64("clippedX").unwrap_or(0.0);
            let clipped_y = ev.field_f64("clippedY").unwrap_or(0.0);
            let clipped_w = ev.field_f64("clippedW").unwrap_or(0.0);
            let clipped_h = ev.field_f64("clippedH").unwrap_or(0.0);
            let effective_opacity = ev.field_f64("effectiveOpacity").unwrap_or(1.0);
            // Hard Layer-1 invariant check at ingestion boundary: discard any off-viewport or tiny leak.
            if clipped_w < 4.0
                || clipped_h < 4.0
                || effective_opacity <= 0.05
                || clipped_x + clipped_w <= 0.0
                || clipped_y + clipped_h <= 0.0
                || clipped_x >= vw
                || clipped_y >= vh
            {
                continue;
            }
            let visible_label = ev.field_str("visibleLabel").unwrap_or("").to_string();
            elements.push(ElementSnapshot {
                elem_key: ev.field_str("elemKey").unwrap_or("").to_string(),
                container_elem_key: ev.field_str("containerElemKey").unwrap_or("").to_string(),
                container_match_state: ev
                    .field_str("containerMatchState")
                    .unwrap_or("none")
                    .to_string(),
                tag: ev.field_str("tag").unwrap_or("div").to_string(),
                role: ev.field_str("role").unwrap_or("generic").to_string(),
                input_type: ev.field_str("inputType").unwrap_or("").to_string(),
                surface_kind: ev.field_str("surfaceKind").unwrap_or("content").to_string(),
                exposure_state: ev
                    .field_str("exposureState")
                    .unwrap_or("unknown")
                    .to_string(),
                enabled: ev.field_bool("enabled").unwrap_or(true),
                editable: ev.field_bool("editable").unwrap_or(false),
                focused: ev.field_bool("focused").unwrap_or(false),
                in_modal: ev.field_bool("inModal").unwrap_or(false),
                clipped_x,
                clipped_y,
                clipped_w,
                clipped_h,
                hit_x: ev.field_f64("hitX").unwrap_or(clipped_x + clipped_w * 0.5),
                hit_y: ev.field_f64("hitY").unwrap_or(clipped_y + clipped_h * 0.5),
                effective_opacity,
                visible_label,
                current_value: ev.field_str("currentValue").unwrap_or("").to_string(),
                aria_expanded: ev.field_bool("ariaExpanded"),
                aria_controls: ev.field_str("ariaControls").unwrap_or("").to_string(),
                reveal_hint: false,
                scrollable_axes: ev.field_str("scrollableAxes").unwrap_or("none").to_string(),
                target_slot_name: ev.field_str("targetSlotName").unwrap_or("").to_string(),
                goal_match_score: ev.field_f64("goalMatchScore").unwrap_or(0.0),
                item_key: ev.field_str("itemKey").unwrap_or("").trim().to_string(),
                item_fields_json: ev.field_str("itemFieldsJson").unwrap_or("").to_string(),
            }.with_reveal_clues(browser_features::RevealClues {
                dom_observation: ev.field_bool("domObservation"),
                word: ev.field_bool("revealWord") == Some(true),
                risk_text: ev.field_bool("riskText"),
                allow_nav: ev.field_bool("allowRevealNav") == Some(true),
                same_origin: ev.field_bool("sameOrigin") == Some(true),
                risk_path: ev.field_bool("riskPath"),
            })?);
        }
    }

    let modal_texts=frame_val.field("modalTexts").and_then(|v|v.as_arr()).into_iter()
        .flatten().filter_map(|v|v.as_str().map(str::to_owned)).collect();
    Ok(ParsedDriverFrame {
        modal_texts,
        has_foreground_text:frame_val.field_bool("hasForegroundText")==Some(true),
        validation_error_count: frame_val.field_i64("validationErrorCount").unwrap_or(0).max(0),
        has_error_alert: frame_val.field_bool("hasErrorAlert") == Some(true),
        stream_active: frame_val.field_bool("streamActive") == Some(true),
        stream_progress: frame_val.field_i64("streamProgress").unwrap_or(0).max(0),
        navigation: frame_val.field_str("pageUrl").map(|url| {
            let next = frame_val.field("nextPage");
            (url.to_owned(), next.and_then(|v| v.field_str("key")).unwrap_or("").to_owned(),
             next.and_then(|v| v.field_str("href")).unwrap_or("").to_owned())
        }),
        recovery: frame_val.field("recoveryWitness").and_then(|v| Some(RecoveryWitness {
            doc:v.field_str("documentId")?.to_owned(), count:v.field_i64("count")?,
            same_site:v.field_bool("sameSite")?, foreground:v.field_bool("foreground")?,
            revision:v.field_i64("revision")?, observed_ms:v.field_i64("observedMs")?,
        })),
        edge: frame_val.field("edge").and_then(|v|EdgeObservation::parse(v,&elements,frame_val)),
        frame: FrameSnapshot {
            doc_epoch,
            frame_rev,
            vw,
            vh,
            scroll_x,
            scroll_y,
            max_scroll_y,
            stack_depth: frame_val.field_i64("stackDepth").unwrap_or(1).clamp(1, 4),
            surface_layer_kind: frame_val
                .field_str("surfaceLayerKind")
                .unwrap_or("root_page")
                .to_string(),
            anchor_scroll_y: frame_val.field_f64("anchorScrollY").unwrap_or(0.0),
            scoped_auth_allowed: false,
            active_elem_key,
            active_editable,
            has_blocking_modal,
            has_auth_barrier,
            has_captcha_barrier,
            has_payment_barrier,
            visual_loading,
            inflight_mutations,
            unassessed_count,
            unassessed_blocking_gap,
            unassessed_json,
        },
        elements,
        visible_texts,
    })
}

fn persist_frame_and_elements(
    db: &BrowserDb,
    run_id: &str,
    step_idx: i64,
    parsed: &ParsedDriverFrame,
) -> Result<i64, String> {
    db.exec_batch("BEGIN IMMEDIATE;")?;
    let res = (|| -> Result<i64, String> {
    let ts = now_ms();
    let f = &parsed.frame;
    let frame_id = db.execute_one(
        "INSERT INTO viewport_frames (
            run_id, step_idx, doc_epoch, frame_rev, vw, vh, scroll_x, scroll_y, max_scroll_y,
            stack_depth, surface_layer_kind, anchor_scroll_y,
            active_elem_key, active_editable, has_blocking_modal, has_auth_barrier,
            has_captcha_barrier, has_payment_barrier, visual_loading, inflight_mutations,
            unassessed_count, unassessed_blocking_gap, unassessed_json, created_at_ms
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24)",
        &[
            SqlParam::Text(run_id.to_string()),
            SqlParam::Int(step_idx),
            SqlParam::Int(f.doc_epoch),
            SqlParam::Int(f.frame_rev),
            SqlParam::Float(f.vw),
            SqlParam::Float(f.vh),
            SqlParam::Float(f.scroll_x),
            SqlParam::Float(f.scroll_y),
            SqlParam::Float(f.max_scroll_y),
            SqlParam::Int(f.stack_depth),
            SqlParam::Text(f.surface_layer_kind.clone()),
            SqlParam::Float(f.anchor_scroll_y),
            SqlParam::Text(f.active_elem_key.clone()),
            SqlParam::Int(if f.active_editable { 1 } else { 0 }),
            SqlParam::Int(if f.has_blocking_modal { 1 } else { 0 }),
            SqlParam::Int(if f.has_auth_barrier { 1 } else { 0 }),
            SqlParam::Int(if f.has_captcha_barrier { 1 } else { 0 }),
            SqlParam::Int(if f.has_payment_barrier { 1 } else { 0 }),
            SqlParam::Int(if f.visual_loading { 1 } else { 0 }),
            SqlParam::Int(f.inflight_mutations),
            SqlParam::Int(f.unassessed_count),
            SqlParam::Int(if f.unassessed_blocking_gap { 1 } else { 0 }),
            SqlParam::Text(f.unassessed_json.clone()),
            SqlParam::Int(ts),
        ],
    )?;

    if let Some((url, key, href)) = &parsed.navigation {
        db.execute_one("INSERT INTO navigation_witnesses(frame_id,page_url,next_key,next_href)
            VALUES (?1,?2,?3,?4)", &[SqlParam::Int(frame_id),SqlParam::Text(url.clone()),
                SqlParam::Text(key.clone()),SqlParam::Text(href.clone())])?;
    }
    if let Some(witness) = &parsed.recovery {
        db.execute_one("INSERT INTO recovery_witnesses(frame_id,witness_json) VALUES (?1,?2)",
            &[SqlParam::Int(frame_id),SqlParam::Text(witness.json())])?;
    }
    for el in &parsed.elements {
        db.execute_one(
            "INSERT INTO viewport_elements (
                frame_id, run_id, elem_key, container_elem_key, container_match_state,
                tag, role, input_type, surface_kind, exposure_state,
                enabled, editable, focused, in_modal,
                clipped_x, clipped_y, clipped_w, clipped_h, hit_x, hit_y,
                effective_opacity, visible_label, current_value, target_slot_name,
                goal_match_score, item_key, item_fields_json, aria_expanded, aria_controls, reveal_hint,
                scrollable_axes
            ) VALUES (
                ?1, ?2, ?3, ?4, ?5,
                ?6, ?7, ?8, ?9, ?10,
                ?11, ?12, ?13, ?14,
                ?15, ?16, ?17, ?18, ?19, ?20,
                ?21, ?22, ?23, ?24,
                ?25, ?26, ?27, ?28, ?29, ?30,
                ?31
            )",
            &[
                SqlParam::Int(frame_id),
                SqlParam::Text(run_id.to_string()),
                SqlParam::Text(el.elem_key.clone()),
                SqlParam::Text(el.container_elem_key.clone()),
                SqlParam::Text(el.container_match_state.clone()),
                SqlParam::Text(el.tag.clone()),
                SqlParam::Text(el.role.clone()),
                SqlParam::Text(el.input_type.clone()),
                SqlParam::Text(el.surface_kind.clone()),
                SqlParam::Text(el.exposure_state.clone()),
                SqlParam::Int(if el.enabled { 1 } else { 0 }),
                SqlParam::Int(if el.editable { 1 } else { 0 }),
                SqlParam::Int(if el.focused { 1 } else { 0 }),
                SqlParam::Int(if el.in_modal { 1 } else { 0 }),
                SqlParam::Float(el.clipped_x),
                SqlParam::Float(el.clipped_y),
                SqlParam::Float(el.clipped_w),
                SqlParam::Float(el.clipped_h),
                SqlParam::Float(el.hit_x),
                SqlParam::Float(el.hit_y),
                SqlParam::Float(el.effective_opacity),
                SqlParam::Text(el.visible_label.clone()),
                SqlParam::Text(el.current_value.clone()),
                SqlParam::Text(el.target_slot_name.clone()),
                SqlParam::Float(el.goal_match_score),
                SqlParam::Text(el.item_key.clone()),
                SqlParam::Text(el.item_fields_json.clone()),
                el.aria_expanded.map_or(SqlParam::Null, |v| SqlParam::Int(v as i64)),
                SqlParam::Text(el.aria_controls.clone()), SqlParam::Int(el.reveal_hint as i64),
                SqlParam::Text(el.scrollable_axes.clone()),
            ],
        )?;
    }
    Ok(frame_id)
    })();
    match res {
        Ok(fid) => {
            db.exec_batch("COMMIT;")?;
            Ok(fid)
        }
        Err(e) => {
            let _ = db.exec_batch("ROLLBACK;");
            Err(e)
        }
    }
}

#[derive(Clone, Copy)]
struct ClickWitness<'a> {
    elem_key: &'a str,
    label: &'a str,
    in_modal: bool,
    optimistic_initial_flip: bool,
    uploaded_bytes: i64,
    artifact_bytes: i64,
}

fn refresh_goal_ledger_from_observation(
    db: &BrowserDb,
    run_id: &str,
    parsed: &ParsedDriverFrame,
    goal: &ParsedGoalSpec,
    clicked_witness: Option<ClickWitness<'_>>,
) -> Result<Vec<LedgerCondition>, String> {
    let extracted_total = db.query_i64(
        "SELECT COUNT(*) FROM extracted_items WHERE run_id = ?1",
        &[SqlParam::Text(run_id.to_string())],
    )?;
    let extracted_feed_cards = if goal.goal_kind == "feed_cruise" {
        db.query_i64(
            "SELECT COUNT(*) FROM extracted_items WHERE run_id = ?1 AND item_key LIKE 'card:%'",
            &[SqlParam::Text(run_id.to_string())],
        )?
    } else {
        extracted_total
    };
    let global_idempotent_hit = clicked_witness.is_none()
        && goal.idempotent_anchor.as_ref().is_some_and(|anc| {
            let needle = anc.to_ascii_lowercase();
            parsed.visible_texts.iter().any(|t| t.to_ascii_lowercase().contains(&needle))
                && matches!(
                    browser_tables::decide_state_gate(true, false, false, false),
                    Ok(browser_tables::StateGateDecision::PreSatisfiedShortCircuit)
                )
        });
    let rows = db.query(
        "SELECT cond_id, cond_kind, slot_name, expected_value, target_count, current_count, required, status, evidence
         FROM goal_ledger WHERE run_id = ?1 ORDER BY cond_row_id ASC",
        &[SqlParam::Text(run_id.to_string())],
    )?;

    let named_fill_slots: HashSet<String> = rows
        .iter()
        .filter(|r| r[1].as_str() == "fill_slot" && !r[2].as_str().is_empty())
        .map(|r| r[2].as_str().to_string())
        .collect();
    let mut out = Vec::with_capacity(rows.len());
    for r in rows {
        let cond_id = r[0].as_str().to_string();
        let cond_kind = r[1].as_str().to_string();
        let slot_name = r[2].as_str().to_string();
        let mut expected_value = r[3].as_str().to_string();
        let target_count = r[4].as_i64();
        let mut current_count = r[5].as_i64();
        let required = r[6].as_i64() != 0;
        let mut status = r[7].as_str().to_string();
        let mut evidence = r[8].as_str().to_string();
        let meta = goal.cond_meta.get(&cond_id);

        if global_idempotent_hit
            && status != "satisfied"
            && evidence != "optimistic_rollback_or_error_rejected"
            && !matches!(cond_kind.as_str(), "extract_items" | "await_stream" | "drill_cards")
        {
            current_count = target_count.max(1);
            status = "satisfied".to_string();
            evidence = format!(
                "idempotent_anchor_present:{}",
                goal.idempotent_anchor.as_deref().unwrap_or("")
            );
        }

        if status != "satisfied"
            && clicked_witness.is_none()
            && evidence != "optimistic_rollback_or_error_rejected"
        {
            if let Some(already_txt) = meta.and_then(|m| m.already_satisfied_text.as_deref()) {
                let needle = already_txt.to_ascii_lowercase();
                if parsed.visible_texts.iter().any(|t| t.to_ascii_lowercase().contains(&needle))
                    && matches!(
                        browser_tables::decide_state_gate(true, false, false, false),
                        Ok(browser_tables::StateGateDecision::PreSatisfiedShortCircuit)
                    )
                {
                    current_count = target_count.max(1);
                    status = "satisfied".to_string();
                    evidence = format!("idempotent_state_present:{}", already_txt);
                }
            }
        }

        match cond_kind.as_str() {
            "fill_slot" => {
                let repair_needed = parsed.validation_error_count > 0
                    && meta
                        .and_then(|m| m.repair_value.as_ref())
                        .is_some_and(|rv| *rv != expected_value)
                    && matches!(
                        browser_tables::decide_state_gate(false, false, false, true),
                        Ok(browser_tables::StateGateDecision::InlineValidationRepair)
                    );
                if repair_needed {
                    if let Some(rv) = meta.and_then(|m| m.repair_value.as_ref()) {
                        expected_value = rv.clone();
                        current_count = 0;
                        status = "pending".to_string();
                        evidence = "inline_validation_repair_armed".to_string();
                        db.execute_one(
                            "UPDATE goal_ledger SET expected_value = ?1 WHERE run_id = ?2 AND cond_id = ?3",
                            &[
                                SqlParam::Text(expected_value.clone()),
                                SqlParam::Text(run_id.to_string()),
                                SqlParam::Text(cond_id.clone()),
                            ],
                        )?;
                    }
                }
                let has_explicit_slot_elem = !slot_name.is_empty()
                    && parsed
                        .elements
                        .iter()
                        .any(|e| e.editable && e.target_slot_name == slot_name);
                let has_exposed_password_elem = parsed.elements.iter().any(|e| {
                    e.editable
                        && e.exposure_state == "exposed"
                        && e.input_type.eq_ignore_ascii_case("password")
                });
                let requires_pwd_elem = !has_explicit_slot_elem
                    && has_exposed_password_elem
                    && meta.is_some_and(|m| {
                        m.slot_role == Some(browser_tables::SlotRole::SecretVaultRef)
                    });
                for el in &parsed.elements {
                    let slot_bound = if slot_name.is_empty() {
                        el.editable
                            && !named_fill_slots.contains(&el.target_slot_name)
                            && (!requires_pwd_elem
                                || el.input_type.eq_ignore_ascii_case("password"))
                    } else {
                        el.target_slot_name == slot_name
                            || (!has_explicit_slot_elem
                                && el.editable
                                && el.target_slot_name.is_empty()
                                && (!requires_pwd_elem
                                    || el.input_type.eq_ignore_ascii_case("password")))
                    };
                    if slot_bound && !expected_value.is_empty() && el.current_value == expected_value {
                        current_count = 1;
                        status = "satisfied".to_string();
                        evidence = format!("echoed_in_{}", el.elem_key);
                        break;
                    }
                }
            }
            "extract_items" => {
                current_count = if slot_name == "feed_card" {
                    extracted_feed_cards
                } else {
                    extracted_total
                };
                if current_count >= target_count {
                    status = "satisfied".to_string();
                    evidence = format!("extracted_{}_of_{}", current_count, target_count);
                } else if goal.goal_kind == "page_read" && current_count > 0 {
                    let chars = db.query_i64("SELECT SUM(length(json_extract(fields_json,'$.text'))) FROM extracted_items WHERE run_id=?1", &[SqlParam::Text(run_id.into())])?;
                    let f = &parsed.frame;
                    let keys = load_collected_keys(db, run_id)?;
                    let exhausted = f.scroll_y >= f.max_scroll_y - 2.0 && !f.visual_loading && f.inflight_mutations == 0
                        && !parsed.elements.iter().any(|el| el.surface_kind == "item" && el.exposure_state == "exposed" && !keys.contains(&el.item_key));
                    if chars >= goal.max_chars {
                        status = "satisfied".into();
                        evidence = "max_chars".into();
                    } else if exhausted {
                        status = "satisfied_at_bottom".into();
                        evidence = "no_new_blocks".into();
                    } else {
                        status = "pending".into();
                        evidence.clear();
                    }
                }
            }
            "dismiss_modal" => {
                if !parsed.frame.has_blocking_modal {
                    current_count = 1;
                    status = "satisfied".to_string();
                    evidence = "no_blocking_modal_in_viewport".to_string();
                } else {
                    current_count = 0;
                    status = "pending".to_string();
                    evidence.clear();
                }
            }
            "reach_text" => {
                // A witness from a previous dialog cannot clear the current blocker.
                if evidence.starts_with("modal_text_matched:") {
                    evidence.clear();
                    status="pending".into();
                    current_count=0;
                }
                let needle = expected_value.to_ascii_lowercase();
                if !needle.is_empty()
                    && parsed
                        .visible_texts
                        .iter()
                        .any(|t| t.to_ascii_lowercase().contains(&needle))
                {
                    current_count = 1;
                    status = "satisfied".to_string();
                    let modal=parsed.frame.has_blocking_modal &&
                        parsed.modal_texts.iter().any(|s|s.to_ascii_lowercase().contains(&needle));
                    evidence = if modal { format!("modal_text_matched:{}",expected_value) }
                        else { format!("visible_text_matched:{}", expected_value) };
                }
            }
            "click_target" => {
                if status != "satisfied" {
                    if let Some(cw) = clicked_witness {
                        if browser_features::click_matches(cw.label, &expected_value, cw.in_modal) {
                            let upload_ok = meta
                                .and_then(|m| m.attachment_id.as_ref())
                                .is_none_or(|_| cw.uploaded_bytes > 0);
                            let artifact_ok = !meta.is_some_and(|m| m.require_artifact_bytes)
                                || cw.artifact_bytes > 0;
                            let sustained_ok = if meta.is_some_and(|m| m.sustained_witness) {
                                let post_active = match meta.and_then(|m| m.confirmed_text.as_deref()) {
                                    Some(ctxt) => {
                                        let needle = ctxt.to_ascii_lowercase();
                                        parsed.visible_texts.iter().any(|t| t.to_ascii_lowercase().contains(&needle))
                                    }
                                    None => cw.optimistic_initial_flip && !parsed.has_error_alert,
                                };
                                matches!(
                                    browser_tables::decide_optimistic_witness(
                                        cw.optimistic_initial_flip,
                                        post_active,
                                        parsed.has_error_alert,
                                    ),
                                    Ok(browser_tables::OptimisticWitnessDecision::SustainedConfirmed)
                                )
                            } else {
                                true
                            };
                            if upload_ok && artifact_ok && sustained_ok {
                                current_count = 1;
                                status = "satisfied".to_string();
                                evidence = if meta.is_some_and(|m| m.sustained_witness) {
                                    format!("sustained_witness_confirmed:{}", cw.elem_key)
                                } else if cw.uploaded_bytes > 0 {
                                    format!("uploaded_bytes:{}:{}", cw.uploaded_bytes, cw.elem_key)
                                } else if cw.artifact_bytes > 0 {
                                    format!("artifact_bytes:{}:{}", cw.artifact_bytes, cw.elem_key)
                                } else {
                                    format!("clicked_live_target:{}", cw.elem_key)
                                };
                            } else if meta.is_some_and(|m| m.sustained_witness) {
                                evidence = "optimistic_rollback_or_error_rejected".to_string();
                            }
                        }
                    }
                }
            }
            "await_stream" => {
                if parsed.stream_progress > current_count {
                    current_count = if target_count > 0 {
                        parsed.stream_progress.min(target_count)
                    } else {
                        parsed.stream_progress
                    };
                }
                let text_ok = expected_value.trim().is_empty()
                    || parsed
                        .visible_texts
                        .iter()
                        .any(|t| t.to_ascii_lowercase().contains(&expected_value.to_ascii_lowercase()));
                if !parsed.stream_active && parsed.stream_progress >= target_count && text_ok {
                    current_count = target_count.max(current_count).max(1);
                    status = "satisfied".to_string();
                    evidence = format!("stream_converged:progress={}", parsed.stream_progress);
                }
            }
            _ => {}
        }

        db.execute_one(
            "UPDATE goal_ledger SET current_count = ?1, status = ?2, evidence = ?3
             WHERE run_id = ?4 AND cond_id = ?5",
            &[
                SqlParam::Int(current_count),
                SqlParam::Text(status.clone()),
                SqlParam::Text(evidence.clone()),
                SqlParam::Text(run_id.to_string()),
                SqlParam::Text(cond_id.clone()),
            ],
        )?;

        out.push(LedgerCondition {
            cond_id,
            cond_kind,
            slot_name,
            expected_value,
            target_count,
            current_count,
            required,
            status,
            evidence,
        });
    }
    Ok(out)
}

fn load_attempt_history(
    db: &BrowserDb,
    doc_epoch: i64,
    run_id: &str,
) -> Result<(HashMap<String, TargetAttemptHistory>, HashSet<String>), String> {
    let rows = db.query(
        "SELECT chosen_op, target_elem_key, actuation_status, no_effect
         FROM receipts r JOIN viewport_frames f ON f.frame_id = r.before_frame_id
         WHERE r.run_id = ?1 AND (r.target_elem_key = '' OR f.doc_epoch = ?2) ORDER BY receipt_id ASC",
        &[SqlParam::Text(run_id.to_string()), SqlParam::Int(doc_epoch)],
    )?;
    let mut by_elem: HashMap<String, TargetAttemptHistory> = HashMap::new();
    let mut global_no_effect: HashSet<String> = HashSet::new();

    for r in rows {
        let op = r[0].as_str().to_string();
        let elem = r[1].as_str().to_string();
        let status = r[2].as_str();
        let no_eff = r[3].as_i64() != 0;
        if elem.is_empty() {
            if no_eff {
                global_no_effect.insert(op);
            } else {
                global_no_effect.remove(&op);
            }
        } else {
            let entry = by_elem.entry(elem).or_default();
            if status == "refused_stale" {
                entry.last_refused_stale = true;
            } else {
                entry.last_refused_stale = false;
                entry.attempted_ops.insert(op.clone());
                if no_eff {
                    entry.last_op_no_effect.insert(op);
                } else {
                    entry.last_op_no_effect.remove(&op);
                }
            }
        }
    }
    Ok((by_elem, global_no_effect))
}

fn load_collected_keys(db: &BrowserDb, run_id: &str) -> Result<HashSet<String>, String> {
    let rows = db.query(
        "SELECT item_key FROM extracted_items WHERE run_id = ?1",
        &[SqlParam::Text(run_id.to_string())],
    )?;
    Ok(rows
        .into_iter()
        .map(|r| r[0].as_str().to_string())
        .collect())
}

fn set_episode_status(
    db: &BrowserDb,
    run_id: &str,
    next_status: &str,
    stop_reason: &str,
    step_count: i64,
    refusal_count: i64,
    consecutive_waits: i64,
    obs_complete: bool,
) -> Result<(), String> {
    db.execute_one(
        "UPDATE episodes
         SET status = ?1, stop_reason = ?2, step_count = ?3, refusal_count = ?4,
             consecutive_waits = ?5, observation_complete = ?6, updated_at_ms = ?7
         WHERE run_id = ?8",
        &[
            SqlParam::Text(next_status.to_string()),
            SqlParam::Text(stop_reason.to_string()),
            SqlParam::Int(step_count),
            SqlParam::Int(refusal_count),
            SqlParam::Int(consecutive_waits),
            SqlParam::Int(if obs_complete { 1 } else { 0 }),
            SqlParam::Int(now_ms()),
            SqlParam::Text(run_id.to_string()),
        ],
    )?;
    Ok(())
}

fn driver_error_code(code: &str) -> &str {
    if browser_tables::DRIVER_ERROR_CODES.contains(&code) { code } else { "UNKNOWN_DRIVER_ERROR" }
}

fn open_error(resp: &JsonVal) -> &str {
    let code=resp.field_str("errorCode").unwrap_or("OPEN_FAILED");
    let detail=resp.field_str("message").unwrap_or("");
    if code=="SESSION_OPEN_ERROR" && browser_tables::DRIVER_ERROR_CODES.contains(&detail) {
        return detail;
    }
    driver_error_code(code)
}

// Run the exact OPEN binding check without creating a TaskSpace, DB or model.
fn cmd_doctor(args:&[String]) -> i32 {
    let [flag,profile]=args else { print_help(); return EXIT_USAGE_OR_ERROR };
    if flag!="--profile-id" { print_help(); return EXIT_USAGE_OR_ERROR }
    if let Err(err)=validate_isolated_profile_id(profile) {
        println!(r#"{{"ok":false,"errorCode":{}}}"#,escape_json_str(err.code()));
        return EXIT_PROFILE_GATE_REFUSED;
    }
    let result=browser_release::driver(resolve_paths(None,None,None).driver_path.as_deref()).and_then(|p| BrowserDriverGuard::spawn(&p))
        .and_then(|mut driver| driver.request(&format!(r#"{{"cmd":"DOCTOR","profileId":{}}}"#,escape_json_str(profile))));
    match result {
        Ok(resp) if resp.field_bool("ok")==Some(true) => {
            println!(r#"{{"ok":true,"check":"ego_isolated_profile"}}"#);
            EXIT_OK
        }
        other => {
            let code=other.as_ref().map(open_error).unwrap_or("DRIVER_IO_ERROR");
            println!(r#"{{"ok":false,"errorCode":{}}}"#,escape_json_str(code));
            EXIT_UNACHIEVABLE_OR_PAUSED
        }
    }
}

fn failure_json(phase: &str, code: &str) -> String {
    format!(r#"{{"phase":{},"errorCode":{}}}"#, escape_json_str(phase), escape_json_str(code))
}

fn record_observation_failure(db: &BrowserDb, id: &str, phase: &str, code: &str,
    reason: &str, steps: i64, refusals: i64, waits: i64) -> Result<(), String> {
    db.exec_batch("BEGIN IMMEDIATE")?;
    let result = (|| {
        db.execute_one("INSERT INTO observation_failures(run_id,phase,error_code) VALUES(?1,?2,?3)",
            &[SqlParam::Text(id.into()), SqlParam::Text(phase.into()), SqlParam::Text(code.into())])?;
        set_episode_status(db,id,"Unachievable",reason,steps,refusals,waits,false)?;
        db.exec_batch("COMMIT")
    })();
    if result.is_err() { db.exec_batch("ROLLBACK")?; }
    result
}

#[derive(Clone, Copy)]
enum ItemOutput<'a> { None, Trace, Inline { limit: usize, db_path: Option<&'a Path>, compact: bool } }

fn mint_resume_checkpoint(
    db: &BrowserDb,
    run_id: &str,
    profile_id: &str,
    profile_tier: browser_tables::ProfileTier,
    goal: &ParsedGoalSpec,
    pause_reason: &str,
    checkpoint_url: &str,
    anchor_scroll_y: f64,
    stack_depth: i64,
) -> Result<String, String> {
    let ts = now_ms();
    let sat_rows = db.query(
        "SELECT cond_id FROM goal_ledger WHERE run_id = ?1 AND status = 'satisfied' ORDER BY cond_row_id ASC",
        &[SqlParam::Text(run_id.to_string())],
    )?;
    let sat_ids: Vec<String> = sat_rows.iter().map(|r| r[0].as_str().to_string()).collect();
    let sat_json = serde_json::to_string(&sat_ids).map_err(|e| e.to_string())?;
    let seed = format!("{run_id}:{profile_id}:{ts}:{pause_reason}");
    let token = format!("resume-{}", &sha256::sha256_hex(seed.as_bytes())[..24]);
    db.execute_one(
        "INSERT INTO resume_checkpoints (
            resume_token, parent_run_id, profile_id, profile_tier, checkpoint_url,
            anchor_scroll_y, stack_depth, pause_reason, satisfied_cond_ids_json,
            goal_json, consumed, created_at_ms
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 0, ?11)",
        &[
            SqlParam::Text(token.clone()),
            SqlParam::Text(run_id.to_string()),
            SqlParam::Text(profile_id.to_string()),
            SqlParam::Text(profile_tier.as_str().to_string()),
            SqlParam::Text(checkpoint_url.to_string()),
            SqlParam::Float(anchor_scroll_y),
            SqlParam::Int(stack_depth.clamp(1, 4)),
            SqlParam::Text(pause_reason.to_string()),
            SqlParam::Text(sat_json),
            SqlParam::Text(goal.raw_json.clone()),
            SqlParam::Int(ts),
        ],
    )?;
    Ok(token)
}

fn build_trace_json(db: &BrowserDb, run_id: &str, include_items: bool) -> Result<String, String> {
    project_trace(db, run_id, if include_items { ItemOutput::Trace } else { ItemOutput::None })
}

fn project_trace(db: &BrowserDb, run_id: &str, output: ItemOutput<'_>) -> Result<String, String> {
    let ep_rows = db.query(
        "SELECT profile_id, source_family, split_bucket, goal_kind, status, stop_reason,
                bound_model_digest, max_steps, step_count, refusal_count, observation_complete,
                model_source,binary_version,driver_source,caller_app,error_code,
                profile_tier,resumed_from_token
         FROM episodes WHERE run_id = ?1",
        &[SqlParam::Text(run_id.to_string())],
    )?;
    let Some(ep) = ep_rows.first() else {
        return Err(format!("run_id '{}' not found in episodes", run_id));
    };

    let failures = db.query("SELECT phase,error_code FROM observation_failures WHERE run_id=?1",
        &[SqlParam::Text(run_id.into())])?;
    let failure = failures.first().map(|r| failure_json(r[0].as_str(), r[1].as_str()))
        .unwrap_or_else(|| "null".into());
    let ledger_rows = db.query(
        "SELECT cond_id, cond_kind, slot_name, expected_value, target_count, current_count, required, status, evidence
         FROM goal_ledger WHERE run_id = ?1 ORDER BY cond_row_id ASC",
        &[SqlParam::Text(run_id.to_string())],
    )?;
    let ledger_json: Vec<String> = ledger_rows
        .iter()
        .map(|r| {
            format!(
                "{{\"id\":{},\"kind\":{},\"slotName\":{},\"expectedValue\":{},\"targetCount\":{},\"currentCount\":{},\"required\":{},\"status\":{},\"evidence\":{}}}",
                escape_json_str(r[0].as_str()),
                escape_json_str(r[1].as_str()),
                escape_json_str(r[2].as_str()),
                escape_json_str(r[3].as_str()),
                r[4].as_i64(),
                r[5].as_i64(),
                if r[6].as_i64() != 0 { "true" } else { "false" },
                escape_json_str(r[7].as_str()),
                escape_json_str(r[8].as_str()),
            )
        })
        .collect();

    let step_rows = db.query(
        "SELECT d.step_idx, d.chosen_op, d.chosen_elem_key, d.label_status,
                r.actuation_status,
                COALESCE(r.refusal_code, ''),
                COALESCE(r.focus_acquired, 0),
                COALESCE(r.echo_matched, 0),
                COALESCE(r.popup_delta, 0),
                COALESCE(r.scroll_delta, 0.0),
                COALESCE(r.dom_added_count, 0),
                COALESCE(r.extracted_delta, 0),
                COALESCE(r.no_effect, 0), pre.frame_id, r.receipt_id, post.frame_id,
                COALESCE(p.sub_progress_reason,d.label_reason), p.progressed, d.decision_id, d.chosen_idx, d.candidates_json, p.sub_progress_reason IS NOT NULL,
                d.bound_model_digest
         FROM decision_steps d
         LEFT JOIN decision_progress p ON p.decision_id=d.decision_id
         LEFT JOIN viewport_frames pre ON pre.frame_id = d.frame_id
           AND pre.run_id = d.run_id AND pre.step_idx = d.step_idx
         LEFT JOIN receipts r ON r.run_id = d.run_id AND r.step_idx = d.step_idx
           AND r.before_frame_id = pre.frame_id AND r.chosen_op = d.chosen_op
           AND r.target_elem_key = d.chosen_elem_key
         LEFT JOIN viewport_frames post ON post.frame_id = r.after_frame_id
           AND post.run_id = d.run_id AND post.step_idx = d.step_idx + 1
         WHERE d.run_id = ?1
         ORDER BY d.step_idx ASC, d.decision_id ASC",
        &[SqlParam::Text(run_id.to_string())],
    )?;
    let teacher_calls = step_rows
        .iter()
        .filter(|r| {
            let d = r[22].as_str();
            d.starts_with("teacher_ok:") || d.starts_with("teacher_fb:")
        })
        .count();
    let teacher_accepted_count = step_rows
        .iter()
        .filter(|r| r[22].as_str().starts_with("teacher_ok:"))
        .count();
    let steps_json: Vec<String> = step_rows
        .iter()
        .map(|r| {
            let status = match &r[4] {
                SqlParam::Null if BrowserOp::from_str(r[1].as_str()).is_some_and(|op| op.is_terminal()) => "terminal",
                SqlParam::Null => "unknown",
                value => value.as_str(),
            };
            // A recorded action can survive a lost observation. Keep the
            // receipt identity, but never present an unsupported effect.
            let delta = |value: String| if matches!(r[15], SqlParam::Null) || status == "unknown" {
                "null".to_string()
            } else { value };
            let id = |v: &SqlParam| match v {
                SqlParam::Int(n) => n.to_string(),
                _ => "null".to_string(),
            };
            let progress=match r[17] {SqlParam::Int(1)=>"true",SqlParam::Int(0)=>"false",_=>"null"};
            let count=browser_flywheel::deserialize_candidates_json(r[20].as_str())
                .map(|(_,g,_)|g.iter().filter(|x|**x).count().to_string()).unwrap_or_else(|_|"null".into());
            let (t_esc, t_acc, t_fail_json, raw_digest) = if let Some(rest) = r[22].as_str().strip_prefix("teacher_ok:") {
                (true, true, "null".to_string(), rest)
            } else if let Some(rest) = r[22].as_str().strip_prefix("teacher_fb:") {
                if let Some((fcode, tail)) = rest.split_once(':').filter(|(fc, _)| !fc.starts_with("op-")) {
                    (true, false, escape_json_str(fcode), tail)
                } else {
                    (true, false, "\"fallback\"".to_string(), rest)
                }
            } else {
                (false, false, "null".to_string(), r[22].as_str())
            };
            let chip_json = raw_digest
                .split_once(':')
                .filter(|(w, _)| w.starts_with("op-"))
                .map_or_else(|| "null".to_string(), |(w, _)| escape_json_str(w));
            format!(
                "{{\"decisionId\":{},\"chosenIndex\":{},\"legalCount\":{},\"scoringChip\":{},\"teacherEscalated\":{t_esc},\"teacherAccepted\":{t_acc},\"teacherFailureReason\":{t_fail_json},\"labelReason\":{},\"goalProgress\":{},\"subProgress\":{},\"stepIdx\":{},\"op\":{},\"targetElemKey\":{},\"labelStatus\":{},\"actuationStatus\":{},\"refusalCode\":{},\"focusAcquired\":{},\"echoMatched\":{},\"popupDelta\":{},\"scrollDelta\":{},\"domAddedCount\":{},\"extractedDelta\":{},\"noEffect\":{},\"beforeFrameId\":{},\"receiptId\":{},\"afterFrameId\":{}}}",
                r[18].as_i64(),r[19].as_i64(),count,chip_json,escape_json_str(r[16].as_str()),progress,r[21].as_i64()!=0,
                r[0].as_i64(),
                escape_json_str(r[1].as_str()),
                escape_json_str(r[2].as_str()),
                escape_json_str(r[3].as_str()),
                escape_json_str(status),
                escape_json_str(r[5].as_str()),
                delta((r[6].as_i64() != 0).to_string()),
                delta((r[7].as_i64() != 0).to_string()),
                delta(r[8].as_i64().to_string()),
                delta(format!("{:.2}", r[9].as_f64())),
                delta(r[10].as_i64().to_string()),
                delta(r[11].as_i64().to_string()),
                delta((r[12].as_i64() != 0).to_string()),
                id(&r[13]), id(&r[14]), id(&r[15]),
            )
        })
        .collect();

    let extracted_count = db.query_i64(
        "SELECT COUNT(*) FROM extracted_items WHERE run_id = ?1",
        &[SqlParam::Text(run_id.to_string())],
    )?;
    let mut item_suffix = String::new();
    if !matches!(output, ItemOutput::None) {
        // UNIQUE(run_id,item_key) enforces deduplication at the evidence owner.
        let items = db.query(
            "SELECT i.step_idx, i.item_key, i.fields_json,
               CASE WHEN COUNT(DISTINCT e.frame_id)=1 THEN MIN(e.frame_id) END
             FROM extracted_items i LEFT JOIN viewport_frames f
               ON f.run_id=i.run_id AND f.step_idx=i.step_idx+1
             LEFT JOIN viewport_elements e ON e.frame_id=f.frame_id AND e.run_id=i.run_id
               AND e.exposure_state='exposed' AND e.surface_kind='item'
               AND e.item_key=i.item_key AND e.item_fields_json=i.fields_json
             WHERE i.run_id=?1 GROUP BY i.item_row_id ORDER BY i.item_row_id",
            &[SqlParam::Text(run_id.to_string())],
        )?;
        let mut rows = Vec::new();
        for item in items {
            let idx = item[0].as_i64();
            let mut matches = step_rows.iter().filter(|s| s[0].as_i64() == idx
                && s[1].as_str() == BrowserOp::ExtractViewportBatch.as_str()
                && s[4].as_str() == "executed" && matches!(s[14], SqlParam::Int(_))
                && matches!(item[3], SqlParam::Int(id) if id == s[15].as_i64()));
            let evidence = match (matches.next(), matches.next()) {
                (Some(s), None) => format!(r#""evidenceStatus":"observed","receiptId":{},"frameId":{},"fieldsJson":{}"#,
                    s[14].as_i64(), s[15].as_i64(), escape_json_str(item[2].as_str())),
                _ if matches!(output, ItemOutput::Inline { .. }) => continue,
                _ => r#""evidenceStatus":"unknown","receiptId":null,"frameId":null,"fieldsJson":null"#.into(),
            };
            if matches!(output, ItemOutput::Inline { limit, .. } if rows.len() == limit) {
                item_suffix.push_str(r#","itemsTruncated":true"#);
                break;
            }
            rows.push(format!(r#"{{"itemKey":{},"stepIdx":{},{}}}"#, escape_json_str(item[1].as_str()), idx, evidence));
        }
        if let ItemOutput::Inline { db_path, .. } = output {
            if item_suffix.is_empty() { item_suffix.push_str(r#","itemsTruncated":false"#); }
            if let Some(path) = db_path {
                item_suffix.push_str(&format!(r#","dbPath":{}"#, escape_json_str(&path.to_string_lossy())));
            }
        }
        item_suffix.push_str(&format!(r#","items":[{}]"#, rows.join(",")));
    }
    if matches!(output, ItemOutput::Trace) {
        let nav = db.query(
            "SELECT r.receipt_id, pre.page_url, pre.next_href, post.page_url, pre.next_key
             FROM receipts r
             JOIN navigation_witnesses pre ON pre.frame_id=r.before_frame_id
             JOIN navigation_witnesses post ON post.frame_id=r.after_frame_id
             JOIN viewport_elements e ON e.frame_id=pre.frame_id AND e.elem_key=pre.next_key
             WHERE r.run_id=?1 AND r.chosen_op='BROWSER_NAV_OP' AND r.actuation_status='executed'
               AND r.target_elem_key=pre.next_key AND e.surface_kind='next_page'
               AND e.exposure_state='exposed' AND e.enabled=1 ORDER BY r.step_idx",
            &[SqlParam::Text(run_id.to_string())],
        )?;
        let navigation: Vec<_> = nav.iter().map(|r| format!(
            r#"{{"receiptId":{},"source":{},"href":{},"arrived":{},"targetElemKey":{}}}"#,
            r[0].as_i64(), escape_json_str(r[1].as_str()), escape_json_str(r[2].as_str()),
            escape_json_str(r[3].as_str()), escape_json_str(r[4].as_str()))).collect();
        if !navigation.is_empty() {
            item_suffix.push_str(&format!(r#","navigation":[{}]"#, navigation.join(",")));
        }
    }
    if ep[3].as_str()=="page_read" {
        let regions=db.query("SELECT DISTINCT j.value FROM viewport_frames f, json_each(f.unassessed_json) j WHERE f.run_id=?1", &[SqlParam::Text(run_id.into())])?;
        item_suffix.push_str(&format!(r#","unassessedRegions":[{}]"#,regions.iter().map(|r|r[0].as_str()).collect::<Vec<_>>().join(",")));
    }
    if matches!(output, ItemOutput::Inline { compact:true, .. }) {
        return Ok(format!(r#"{{"ok":true,"runId":{},"status":{},"stopReason":{},"extractedItemsCount":{},"observationFailure":{}{} }}"#,
            escape_json_str(run_id), escape_json_str(ep[4].as_str()), escape_json_str(ep[5].as_str()), extracted_count, failure, item_suffix));
    }
    // Project observations once per run. Never infer a missing receipt from
    // adjacent frames, or expose page text and input values in this summary.
    let frames = db.query(
        "SELECT frame_id, step_idx, doc_epoch, frame_rev, vw, vh, scroll_x, scroll_y,
                unassessed_count, unassessed_blocking_gap, has_captcha_barrier,
                COALESCE(witness_json,'null'), has_auth_barrier, has_payment_barrier,
                has_blocking_modal, visual_loading, inflight_mutations,
                (SELECT count(*) FROM viewport_elements e WHERE e.frame_id=viewport_frames.frame_id),
                stack_depth, surface_layer_kind, anchor_scroll_y
         FROM viewport_frames LEFT JOIN recovery_witnesses USING(frame_id)
         WHERE run_id = ?1 ORDER BY step_idx, frame_id",
        &[SqlParam::Text(run_id.to_string())],
    )?;
    let frame_json: Vec<_> = frames.iter().map(|f| format!(
        r#"{{"frameId":{},"stepIdx":{},"docEpoch":{},"frameRev":{},"vw":{},"vh":{},"scrollX":{},"scrollY":{},"stackDepth":{},"surfaceLayerKind":{},"anchorScrollY":{},"unassessedCount":{},"unassessedBlockingGap":{},"hasCaptchaBarrier":{},"recoveryWitness":{},"hasAuthBarrier":{},"hasPaymentBarrier":{},"hasBlockingModal":{},"visualLoading":{},"inflightMutations":{},"elementCount":{}}}"#,
        f[0].as_i64(), f[1].as_i64(), f[2].as_i64(), f[3].as_i64(),
        f[4].as_f64(), f[5].as_f64(), f[6].as_f64(), f[7].as_f64(),
        f[18].as_i64(), escape_json_str(f[19].as_str()), f[20].as_f64(),
        f[8].as_i64(), f[9].as_i64() != 0, f[10].as_i64() != 0, f[11].as_str(),
        f[12].as_i64()!=0, f[13].as_i64()!=0, f[14].as_i64()!=0, f[15].as_i64()!=0, f[16].as_i64(), f[17].as_i64(),
    )).collect();
    let minted_resume_token = db
        .query(
            "SELECT resume_token FROM resume_checkpoints WHERE parent_run_id = ?1 ORDER BY created_at_ms DESC LIMIT 1",
            &[SqlParam::Text(run_id.to_string())],
        )
        .ok()
        .and_then(|rows| rows.first().map(|r| r[0].as_str().to_string()))
        .filter(|s| !s.is_empty());
    let resumed_from = (!ep[17].as_str().is_empty()).then(|| ep[17].as_str());

    Ok(format!(
        "{{\"ok\":true,\"runId\":{},\"profileId\":{},\"profileTier\":{},\"resumeToken\":{},\"resumedFromToken\":{},\"sourceFamily\":{},\"splitBucket\":{},\"goalKind\":{},\"status\":{},\"stopReason\":{},\"boundModelDigest\":{},\"maxSteps\":{},\"stepCount\":{},\"refusalCount\":{},\"observationComplete\":{},\"framesCount\":{},\"extractedItemsCount\":{},\"goalLedger\":[{}],\"steps\":[{}],\"frames\":[{}]{}}}",
        escape_json_str(run_id),
        escape_json_str(ep[0].as_str()),
        escape_json_str(ep[16].as_str()),
        json!(minted_resume_token),
        json!(resumed_from),
        escape_json_str(ep[1].as_str()),
        escape_json_str(ep[2].as_str()),
        escape_json_str(ep[3].as_str()),
        escape_json_str(ep[4].as_str()),
        escape_json_str(ep[5].as_str()),
        escape_json_str(ep[6].as_str()),
        ep[7].as_i64(),
        ep[8].as_i64(),
        ep[9].as_i64(),
        if ep[10].as_i64() != 0 { "true" } else { "false" },
        frames.len(),
        extracted_count,
        ledger_json.join(","),
        steps_json.join(","),
        frame_json.join(","),
        format!(r#"{item_suffix},"teacherCalls":{teacher_calls},"teacherAcceptedCount":{teacher_accepted_count},"observationFailure":{failure},"modelDigest":{},"modelSource":{},"binaryVersion":{},"driverSource":{},"callerApp":{},"errorCode":{}"#,
            json!((ep[6].as_str().len()==64).then_some(ep[6].as_str())),json!(ep[11].as_str()),json!(ep[12].as_str()),json!(ep[13].as_str()),json!(ep[14].as_str()),json!((!ep[15].as_str().is_empty()).then(||ep[15].as_str()))),
    ))
}

// @table:protocols
const SUBCOMMAND_SPECS: &[(&str, &str, &[&str])] = &[
    ("search", "web_search", &["--engine", "--query", "--top", "--follow-next-page", "--load-more", "--read-top", "--allow-loopback-fixture", "--fixture-search-url"]),
    ("read", "page_read", &["--url", "--profile-id", "--max-chars", "--max-steps", "--allow-loopback-fixture"]),
    ("browse", "feed_cruise", &["--url", "--profile-id", "--cards", "--drill-top", "--filter", "--max-slides", "--comments-top", "--max-steps", "--resume-token", "--allow-loopback-fixture"]),
];

fn argument_error(code: &str) -> i32 {
    println!(r#"{{"ok":false,"errorCode":"{code}"}}"#);
    EXIT_USAGE_OR_ERROR
}

fn safe_http_url(raw: &str) -> bool {
    let Some((scheme, rest)) = raw.split_once("://") else { return false };
    let authority = rest.split(['/', '?', '#']).next().unwrap();
    (scheme.eq_ignore_ascii_case("https") || scheme.eq_ignore_ascii_case("http"))
        && !authority.is_empty() && !authority.contains(['@', '\\'])
        && !authority.contains(char::is_whitespace) && !raw.contains(char::is_control)
}

fn extract_url_host(raw: &str) -> Option<String> {
    let (_, rest) = raw.split_once("://")?;
    let authority = rest.split(['/', '?', '#']).next()?;
    if authority.starts_with('[') {
        let end = authority.find(']')?;
        Some(authority[1..end].to_ascii_lowercase())
    } else {
        Some(authority.split(':').next()?.to_ascii_lowercase())
    }
}

fn extract_url_origin(raw: &str) -> String {
    if let Some((scheme, rest)) = raw.split_once("://") {
        let authority = rest.split(['/', '?', '#']).next().unwrap_or("local");
        format!("{}://{}", scheme.to_ascii_lowercase(), authority.to_ascii_lowercase())
    } else {
        "file://local".to_string()
    }
}

fn evaluate_origin_pacing_ledger(
    db: &BrowserDb,
    profile_id: &str,
    origin: &str,
    profile: browser_tables::PacingProfile,
) -> Result<browser_tables::OriginPacingDecision, String> {
    let now = now_ms();
    let spec = browser_tables::kinematics_spec(profile);
    let rows = db.query(
        "SELECT window_1m_start_ms, window_1m_actions, window_15m_start_ms, window_15m_actions,
                soft_risk_score, cooldown_until_ms
         FROM origin_pacing_ledger WHERE profile_id = ?1 AND origin = ?2",
        &[SqlParam::Text(profile_id.to_string()), SqlParam::Text(origin.to_string())],
    )?;
    let Some(r) = rows.first() else {
        return browser_tables::decide_origin_pacing(false, false, false, false);
    };
    let actions_1m = if now.saturating_sub(r[0].as_i64()) < 60_000 { r[1].as_i64() } else { 0 };
    let actions_15m = if now.saturating_sub(r[2].as_i64()) < 900_000 { r[3].as_i64() } else { 0 };
    let soft_risk = r[4].as_i64();
    let cooldown_until = r[5].as_i64();
    browser_tables::decide_origin_pacing(
        cooldown_until > now,
        actions_1m >= spec.max_actions_1m,
        actions_15m >= spec.max_actions_15m,
        soft_risk > 0,
    )
}

fn record_origin_pacing_step(
    db: &BrowserDb,
    profile_id: &str,
    origin: &str,
    is_nav: bool,
    counted_action: bool,
    risk_triggered: bool,
) -> Result<(), String> {
    let now = now_ms();
    let rows = db.query(
        "SELECT window_1m_start_ms, window_1m_actions, window_15m_start_ms, window_15m_actions,
                window_1h_start_ms, window_1h_navs, soft_risk_score, cooldown_until_ms
         FROM origin_pacing_ledger WHERE profile_id = ?1 AND origin = ?2",
        &[SqlParam::Text(profile_id.to_string()), SqlParam::Text(origin.to_string())],
    )?;
    let inc_act = i64::from(counted_action);
    let inc_nav = i64::from(is_nav);
    let (w1_start, w1_act, w15_start, w15_act, w1h_start, w1h_nav, next_risk, next_cooldown) =
        if let Some(r) = rows.first() {
            let (s1, a1) = if now.saturating_sub(r[0].as_i64()) < 60_000 {
                (r[0].as_i64(), r[1].as_i64() + inc_act)
            } else {
                (now, inc_act)
            };
            let (s15, a15) = if now.saturating_sub(r[2].as_i64()) < 900_000 {
                (r[2].as_i64(), r[3].as_i64() + inc_act)
            } else {
                (now, inc_act)
            };
            let (sh, nh) = if now.saturating_sub(r[4].as_i64()) < 3_600_000 {
                (r[4].as_i64(), r[5].as_i64() + inc_nav)
            } else {
                (now, inc_nav)
            };
            let prev_risk = r[6].as_i64().max(0);
            let (nr, cd) = if risk_triggered {
                let escalated = (prev_risk + 1).min(6);
                let backoff_ms = (15_000i64.saturating_mul(1i64 << (escalated - 1))).min(300_000);
                (escalated, now.saturating_add(backoff_ms))
            } else {
                (prev_risk, r[7].as_i64())
            };
            (s1, a1, s15, a15, sh, nh, nr, cd)
        } else {
            let (nr, cd) = if risk_triggered {
                (1, now.saturating_add(15_000))
            } else {
                (0, 0)
            };
            (now, inc_act, now, inc_act, now, inc_nav, nr, cd)
        };
    db.execute(
        "INSERT INTO origin_pacing_ledger (
            profile_id, origin, window_1m_start_ms, window_1m_actions,
            window_15m_start_ms, window_15m_actions, window_1h_start_ms, window_1h_navs,
            soft_risk_score, cooldown_until_ms, updated_at_ms
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
         ON CONFLICT(profile_id, origin) DO UPDATE SET
            window_1m_start_ms = excluded.window_1m_start_ms,
            window_1m_actions = excluded.window_1m_actions,
            window_15m_start_ms = excluded.window_15m_start_ms,
            window_15m_actions = excluded.window_15m_actions,
            window_1h_start_ms = excluded.window_1h_start_ms,
            window_1h_navs = excluded.window_1h_navs,
            soft_risk_score = excluded.soft_risk_score,
            cooldown_until_ms = excluded.cooldown_until_ms,
            updated_at_ms = excluded.updated_at_ms",
        &[
            SqlParam::Text(profile_id.to_string()),
            SqlParam::Text(origin.to_string()),
            SqlParam::Int(w1_start),
            SqlParam::Int(w1_act),
            SqlParam::Int(w15_start),
            SqlParam::Int(w15_act),
            SqlParam::Int(w1h_start),
            SqlParam::Int(w1h_nav),
            SqlParam::Int(next_risk),
            SqlParam::Int(next_cooldown),
            SqlParam::Int(now),
        ],
    )?;
    Ok(())
}

fn is_loopback_host(host: &str) -> bool {
    let h = host.trim_start_matches('[').trim_end_matches(']').to_ascii_lowercase();
    h == "127.0.0.1"
        || h == "::1"
        || h == "localhost"
        || h.ends_with(".localhost")
        || h.starts_with("127.")
}

fn is_non_loopback_private_host(host: &str) -> bool {
    let h = host.trim_start_matches('[').trim_end_matches(']').to_ascii_lowercase();
    if h.is_empty() || h == "0.0.0.0" || h == "::" {
        return true;
    }
    if h.starts_with("10.")
        || h.starts_with("192.168.")
        || h.starts_with("169.254.")
        || h.starts_with("0.")
        || h.starts_with("fe80:")
        || h.starts_with("fc")
        || h.starts_with("fd")
        || h.starts_with("::ffff:127.")
        || h.starts_with("::ffff:10.")
        || h.starts_with("::ffff:192.168.")
        || h.starts_with("::ffff:169.254.")
    {
        return true;
    }
    if let Some(rest) = h.strip_prefix("172.") {
        if let Some(octet_str) = rest.split('.').next() {
            if let Ok(octet) = octet_str.parse::<u8>() {
                if (16..=31).contains(&octet) {
                    return true;
                }
            }
        }
    }
    false
}

fn check_safe_read_url(raw: &str, allow_loopback: bool) -> Result<(), &'static str> {
    if !safe_http_url(raw) {
        return Err("UNSAFE_URL_SCHEME");
    }
    let Some(host) = extract_url_host(raw) else {
        return Err("UNSAFE_URL_SCHEME");
    };
    if is_non_loopback_private_host(&host) {
        return Err("UNSAFE_URL_SSRF");
    }
    if is_loopback_host(&host) && !allow_loopback {
        return Err("UNSAFE_URL_SSRF");
    }
    Ok(())
}

fn shortcut(kind: &str, allowed: &[&str], args: &[String]) -> Result<i32, &'static str> {
    const INVALID: &str = "ARGUMENTS_INVALID";
    let mut flags = HashMap::new();
    let mut iter = args.iter().map(String::as_str);
    while let Some(key) = iter.next() {
        if !allowed.contains(&key) && !matches!(key, "--compact" | "--db-path") { return Err(INVALID); }
        let value = match key {
            "--compact" | "--follow-next-page" | "--load-more" | "--allow-loopback-fixture" => "true",
            _ => iter.next().filter(|v| !v.trim().is_empty() && !v.starts_with("--")).ok_or(INVALID)?,
        };
        if flags.insert(key, value).is_some() { return Err(INVALID); }
    }
    let allow_loopback = flags.contains_key("--allow-loopback-fixture");
    if kind == "feed_cruise" {
        let resume_tok = flags.get("--resume-token").copied();
        let url_opt = flags.get("--url").copied();
        if resume_tok.is_none() && url_opt.is_none() {
            return Err(INVALID);
        }
        if let Some(u) = url_opt {
            check_safe_read_url(u, allow_loopback)?;
        }
        let profile_id = flags.get("--profile-id").copied().unwrap_or("iso-cruise");
        let cards = flags
            .get("--cards")
            .unwrap_or(&"6")
            .parse::<usize>()
            .ok()
            .filter(|n| (1..=50).contains(n))
            .ok_or(INVALID)?;
        let drill_top = flags
            .get("--drill-top")
            .unwrap_or(&"2")
            .parse::<usize>()
            .ok()
            .filter(|n| *n <= 10)
            .ok_or(INVALID)?;
        let max_slides = flags
            .get("--max-slides")
            .unwrap_or(&"4")
            .parse::<usize>()
            .ok()
            .filter(|n| (1..=12).contains(n))
            .ok_or(INVALID)?;
        let comments_top = flags
            .get("--comments-top")
            .unwrap_or(&"5")
            .parse::<usize>()
            .ok()
            .filter(|n| *n <= 20)
            .ok_or(INVALID)?;
        let max_steps = flags
            .get("--max-steps")
            .unwrap_or(&"96")
            .parse::<i64>()
            .ok()
            .filter(|n| (1..=browser_tables::MAX_FEED_CRUISE_STEPS).contains(n))
            .ok_or(INVALID)?;
        let filter_kw = flags.get("--filter").copied().unwrap_or("");
        return Ok(run_feed_cruise(
            url_opt,
            profile_id,
            cards,
            drill_top,
            filter_kw,
            max_slides,
            comments_top,
            max_steps,
            resume_tok,
            allow_loopback,
            flags.contains_key("--compact"),
            flags.get("--db-path").copied(),
        ));
    }
    let mut run = vec!["--goal".to_owned()];
    if kind == "page_read" {
        let url = flags.get("--url").ok_or(INVALID)?;
        if !safe_http_url(url) { return Err(INVALID); }
        let profile_id = flags.get("--profile-id").copied().unwrap_or("iso-search");
        let mut goal = serde_json::json!({"goalKind":kind,"profileId":profile_id,"url":url});
        if allow_loopback {
            goal["allowLoopbackFixture"] = true.into();
        }
        for (flag, field) in [("--max-chars","maxChars"),("--max-steps","maxSteps")] {
            if let Some(value) = flags.get(flag) {
                goal[field] = value.parse::<u32>().ok().filter(|n| *n>0).ok_or(INVALID)?.into();
            }
        }
        goal["conditions"] = serde_json::json!([{"id":"blocks","kind":"extract_items","targetCount":60}]);
        run.push(goal.to_string());
        if let Some(path) = flags.get("--db-path") { run.extend(["--db-path".into(), (*path).into()]); }
        return Ok(cmd_run(&run, false, Some((60, flags.contains_key("--compact")))));
    }
    let read_top = if let Some(v) = flags.get("--read-top") {
        Some(v.parse::<usize>().ok().filter(|n| (1..=5).contains(n)).ok_or(INVALID)?)
    } else {
        None
    };
    let top = flags.get("--top").unwrap_or(&"10").parse::<usize>().ok()
        .filter(|n| (1..=50).contains(n)).ok_or(INVALID)?;
    let engine = flags.get("--engine").ok_or(INVALID)?;
    let query = flags.get("--query").ok_or(INVALID)?;
    let follow = flags.contains_key("--follow-next-page");
    let more = flags.contains_key("--load-more");
    if follow && more { return Err(INVALID); }
    // Bind the same frozen route module as the driver at build time; never interpolate user input into module source.
    const ROUTE: &str = r#"
        const [,engine,query,follow,more] = process.argv;
        const row = searchRoutes.find(([,r,s]) => r.engine===engine && s.goalKind==='web_search');
        if (!row) process.exit(1);
        const [base,r,s] = row;
        if ((follow==='true' && !r.next) || (more==='true' && !r.more)) process.exit(1);
        const url = new URL(base);
        url.searchParams.set(r.param,query);
        for (const [key,value] of Object.entries(r.fixed??{})) url.searchParams.set(key,value);
        console.log(JSON.stringify({url:url.href,profileId:s.profileId,maxSteps:follow==='true'?s.maxSteps:200}));
    "#;
    const ROUTE_ERROR: &str = "ROUTE_LOAD_ERROR";
    let routes = include_str!("../../application/browser-runner/search-routes.mjs");
    let response = Command::new("node").args(["--input-type=module","-e",&format!("{routes}\n{ROUTE}"),"--"])
        .arg(engine).arg(query).arg(follow.to_string()).arg(more.to_string()).output().map_err(|_| ROUTE_ERROR)?;
    if !response.status.success() { return Err(if response.stderr.is_empty() { INVALID } else { ROUTE_ERROR }); }
    let mut goal: serde_json::Value = serde_json::from_slice(&response.stdout).map_err(|_| ROUTE_ERROR)?;
    if let Some(fixture_url) = flags.get("--fixture-search-url") {
        if !allow_loopback || !safe_http_url(fixture_url) {
            return Err(INVALID);
        }
        let Some(host) = extract_url_host(fixture_url) else {
            return Err(INVALID);
        };
        if !is_loopback_host(&host) {
            return Err(INVALID);
        }
        goal["url"] = (*fixture_url).into();
        goal["fixtureEngine"] = (*engine).into();
    }
    if allow_loopback {
        goal["allowLoopbackFixture"] = true.into();
    }
    goal["goalKind"] = kind.into();
    goal["followNextPage"] = follow.into();
    goal["loadMore"] = more.into();
    goal["conditions"] = serde_json::json!([{"id":"items","kind":"extract_items","targetCount":top}]);
    if let Some(k) = read_top {
        return Ok(run_search_read(
            engine,
            query,
            &goal.to_string(),
            top,
            k,
            allow_loopback,
            flags.get("--db-path").copied(),
        ));
    }
    run.push(goal.to_string());
    if let Some(path) = flags.get("--db-path") { run.extend(["--db-path".into(), (*path).into()]); }
    Ok(cmd_run(&run, false, Some((top, flags.contains_key("--compact")))))
}

fn cmd_run(args: &[String], version: bool, search: Option<(usize, bool)>) -> i32 {
    let (code, _, _) = run_episode_internal(args, version, search, None, false);
    code
}

fn run_episode_internal(
    args: &[String],
    version: bool,
    search: Option<(usize, bool)>,
    parent_run_id: Option<&str>,
    capture: bool,
) -> (i32, Option<String>, Option<String>) {
    let mut inline = search.is_some();
    let mut teacher_force = false;
    let mut opts = HashMap::new();
    let mut args = args.iter();
    let mut invalid = None;
    while let Some(k) = args.next() {
        let key = match k.as_str() {
            "--json" => continue,
            "--inline-items" => {
                inline = true;
                continue;
            }
            "--teacher-force" => {
                teacher_force = true;
                continue;
            }
            "--model-path" => "--model",
            "--driver-path" => "--driver",
            "--model" | "--driver" | "--db-path" | "--chips-dir" | "--caller" | "--goal" | "--run-id" | "--resume-token" | "--teacher-url" | "--teacher-cmd" | "--teacher-model" | "--teacher-tau" | "--teacher-timeout-ms" => k.as_str(),
            _ => {
                invalid = Some(k);
                break;
            }
        };
        let Some(v) = args.next() else {
            invalid = Some(k);
            break;
        };
        opts.insert(key, v.as_str());
    }
    let get = |key: &str| opts.get(key).copied();
    let paths = resolve_paths_with_chips(get("--db-path"), get("--model"), get("--driver"), get("--chips-dir"));
    let release = Release::resolve(&paths);
    let caller = browser_telemetry::Caller::new(get("--caller").map(String::from));
    let chips_enabled = browser_modular_chips::should_enable_browser_chips(
        paths.explicit_chips,
        paths.explicit_model,
    )
    .unwrap_or(false);
    let version_chips_res = if version && chips_enabled {
        browser_modular_chips::BrowserChipBundle::load_from_dir(
            paths.chips_dir.clone(),
            paths.explicit_chips,
        )
        .map(Some)
    } else {
        Ok(None)
    };
    let finish = |run_id: Option<String>, mut body: Value, exit: i32, written: Result<(), String>, chips: Option<&browser_modular_chips::BrowserChipBundle>| -> (i32, Option<String>, Option<String>) {
        if capture {
            release.stamp(&mut body);
            body["telemetry"] = browser_telemetry::receipt_with_chips(
                &paths,
                &caller.app,
                release.source,
                chips,
                chips_enabled,
                written,
            );
            (exit, run_id, Some(body.to_string()))
        } else {
            let code = caller.emit(&paths, &release, chips, body, exit, written);
            (code, run_id, None)
        }
    };
    let reject = |code: &str, message: &str, exit| {
        finish(
            None,
            json!({"ok":false,"status":"Rejected","errorCode":code,"message":message}),
            exit,
            Err("preflight rejected before episode creation".into()),
            None,
        )
    };
    if let Some(k) = invalid {
        return reject("INVALID_FLAG", k, 1);
    }
    if version {
        let mut body = match (&release.model, &version_chips_res) {
            (Err(e), _) => json!({"ok":false,"errorCode":"POLICY_MODEL_INVALID","message":e}),
            (Ok(_), Err(e)) => json!({"ok":false,"errorCode":"CHIP_BUNDLE_INVALID","message":e}),
            (Ok(_), Ok(_)) => match browser_release::driver(paths.driver_path.as_deref()) {
                Ok(_) => json!({"ok":true}),
                Err(e) => json!({"ok":false,"errorCode":"DRIVER_UNAVAILABLE","message":e}),
            },
        };
        release.stamp(&mut body);
        let loaded_ref = version_chips_res.as_ref().ok().and_then(|o| o.as_ref());
        let chip_info = browser_modular_chips::chip_sources_summary(
            loaded_ref,
            &paths.chips_dir,
            chips_enabled,
        );
        body["chipsDir"] = chip_info["chipsDir"].clone();
        body["chipsEnabled"] = chip_info["chipsEnabled"].clone();
        body["chipsLoadedCount"] = chip_info["installedCount"].clone();
        body["chipSources"] = chip_info["chipSources"].clone();
        body["chipDigests"] = chip_info["chipDigests"].clone();
        let text = body.to_string();
        if !capture {
            println!("{text}");
        }
        return (i32::from(body["ok"] != true), None, capture.then_some(text));
    }
    let teacher_cfg = match browser_teacher::TeacherConfig::from_flags_and_env_ext(
        get("--teacher-url"),
        get("--teacher-cmd"),
        get("--teacher-model"),
        get("--teacher-tau"),
        teacher_force,
        get("--teacher-timeout-ms"),
    ) {
        Ok(cfg) => cfg,
        Err(e) => return reject("INVALID_TEACHER_CONFIG", &e, EXIT_USAGE_OR_ERROR),
    };
    let cli_resume = get("--resume-token").map(str::trim).filter(|s| !s.is_empty());
    let explicit_goal_opt = match get("--goal") {
        Some(input) => {
            let raw = if input.trim_start().starts_with('{') {
                input.to_owned()
            } else {
                match fs::read_to_string(input) {
                    Ok(s) => s,
                    Err(e) => return reject("GOAL_READ_ERROR", &e.to_string(), 1),
                }
            };
            match parse_goal_spec(&raw) {
                Ok(g) => Some(g),
                Err(e) => return reject("INVALID_GOAL_SPEC", &e, 1),
            }
        }
        None if cli_resume.is_some() => None,
        None => return reject("MISSING_GOAL", "--goal or --resume-token required", 1),
    };
    let active_resume_token = cli_resume
        .map(str::to_string)
        .or_else(|| explicit_goal_opt.as_ref().and_then(|g| g.resume_token.clone()));
    if active_resume_token.is_some() && !paths.db_path.exists() {
        return reject("INVALID_RESUME_TOKEN", "resume token database does not exist", 1);
    }
    if let Some(ref g) = explicit_goal_opt {
        if !safe_http_url(&g.url) {
            return reject("ARGUMENTS_INVALID", "only http(s) URLs without userinfo are allowed", EXIT_USAGE_OR_ERROR);
        }
        if let Err(e) = browser_tables::classify_isolated_profile(&g.profile_id, g.explicit_profile_tier.as_deref()) {
            return reject(e.code(), &e.message(), EXIT_PROFILE_GATE_REFUSED);
        }
    }
    // A read-only host can still execute with the complete causal ledger in memory.
    // Never replay after dispatch or bypass a rejected ledger transaction.
    let (db, write) = match BrowserDb::open(&paths.db_path) {
        Ok(db) => (db, Ok(())),
        Err(error) => match BrowserDb::open(Path::new(":memory:")) {
            Ok(db) => (db, Err(error)),
            Err(e) => {
                return finish(
                    None,
                    json!({"ok":false,"errorCode":"DB_OPEN_ERROR","message":e}),
                    1,
                    Err(error),
                    None,
                )
            }
        },
    };
    let (mut goal, checkpoint_parent_run_id, resumed_satisfied_ids) = if let Some(ref tok) = active_resume_token {
        let cp_rows = match db.query(
            "SELECT parent_run_id, profile_id, checkpoint_url, anchor_scroll_y, satisfied_cond_ids_json, goal_json, consumed
             FROM resume_checkpoints WHERE resume_token = ?1",
            &[SqlParam::Text(tok.clone())],
        ) {
            Ok(r) => r,
            Err(e) => return reject("DB_QUERY_ERROR", &e, 1),
        };
        let Some(cp) = cp_rows.first() else {
            return reject("INVALID_RESUME_TOKEN", "unknown resume token", 1);
        };
        if cp[6].as_i64() != 0 {
            return reject("INVALID_RESUME_TOKEN", "resume token already consumed", 1);
        }
        let cp_parent = cp[0].as_str().to_string();
        let cp_profile = cp[1].as_str().to_string();
        let cp_url = cp[2].as_str().to_string();
        let cp_scroll = cp[3].as_f64();
        let sat_set: HashSet<String> = serde_json::from_str::<Vec<String>>(cp[4].as_str())
            .unwrap_or_default()
            .into_iter()
            .collect();
        let resolved_goal = match explicit_goal_opt {
            Some(mut g) => {
                if g.profile_id.trim() != cp_profile {
                    return reject(
                        "RESUME_PROFILE_MISMATCH",
                        "resume token belongs to a different isolated profileId",
                        EXIT_PROFILE_GATE_REFUSED,
                    );
                }
                if g.initial_scroll_y <= 0.0 {
                    g.initial_scroll_y = cp_scroll;
                }
                g
            }
            None => {
                let mut g = match parse_goal_spec(cp[5].as_str()) {
                    Ok(parsed) => parsed,
                    Err(e) => return reject("INVALID_GOAL_SPEC", &e, 1),
                };
                g.url = cp_url;
                g.initial_scroll_y = cp_scroll;
                g
            }
        };
        (resolved_goal, Some(cp_parent), sat_set)
    } else {
        match explicit_goal_opt {
            Some(g) => (g, None, HashSet::new()),
            None => return reject("MISSING_GOAL", "--goal required", 1),
        }
    };
    if !safe_http_url(&goal.url) {
        return reject("ARGUMENTS_INVALID", "only http(s) URLs without userinfo are allowed", EXIT_USAGE_OR_ERROR);
    }
    inline |= goal.goal_kind == "page_read";
    let (verified_profile, profile_tier) = match browser_tables::classify_isolated_profile(
        &goal.profile_id,
        goal.explicit_profile_tier.as_deref(),
    ) {
        Ok(pair) => pair,
        Err(e) => return reject(e.code(), &e.message(), EXIT_PROFILE_GATE_REFUSED),
    };
    goal.profile_id = verified_profile.clone();
    let ts = now_ms();
    let run_id = get("--run-id")
        .map(String::from)
        .unwrap_or_else(|| format!("run-{ts}-{}", std::process::id()));
    let effective_parent = checkpoint_parent_run_id
        .as_deref()
        .or(parent_run_id)
        .unwrap_or("");
    // A run is executable only after all conditions have been committed together.
    let create_episode = || -> Result<(), String> {
        db.exec_batch("BEGIN IMMEDIATE;")?;
        if let Some(ref tok) = active_resume_token {
            db.execute_one(
                "UPDATE resume_checkpoints SET consumed = 1 WHERE resume_token = ?1 AND consumed = 0",
                &[SqlParam::Text(tok.clone())],
            )?;
        }
        db.execute_one(
            "INSERT INTO episodes (
                run_id, profile_id, profile_tier, resumed_from_token, source_family, layout_family_hash, split_bucket, goal_kind, goal_json,
                parent_run_id, status, stop_reason, bound_model_digest, max_steps, step_count,
                refusal_count, consecutive_waits, observation_complete, created_at_ms, updated_at_ms,
                caller_app, caller_task_id, binary_version, model_source, driver_source
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 'Created', '', ?11, ?12, 0, 0, 0, 1, ?13, ?13, ?14, ?15, ?16, ?17, ?18)",
            &[
                SqlParam::Text(run_id.clone()),
                SqlParam::Text(verified_profile.clone()),
                SqlParam::Text(profile_tier.as_str().to_string()),
                SqlParam::Text(active_resume_token.clone().unwrap_or_default()),
                SqlParam::Text(goal.source_family.clone()),
                SqlParam::Text(goal.layout_family_hash.clone()),
                SqlParam::Text(goal.split_bucket.clone()),
                SqlParam::Text(goal.goal_kind.clone()),
                SqlParam::Text(goal.raw_json.clone()),
                SqlParam::Text(effective_parent.to_string()),
                SqlParam::Text(release.digest.clone().unwrap_or_default()),
                SqlParam::Int(goal.max_steps),
                SqlParam::Int(ts),
                SqlParam::Text(caller.app.clone()),
                caller.task.clone(),
                SqlParam::Text(VERSION.into()),
                SqlParam::Text(release.source.into()),
                SqlParam::Text(release.driver_source.into()),
            ],
        )?;
        let mut carried_items = 0i64;
        let mut carried_feed_cards = 0i64;
        let mut carried_drills = 0i64;
        if let Some(ref cp_parent) = checkpoint_parent_run_id {
            db.execute(
                "INSERT OR IGNORE INTO extracted_items (run_id, step_idx, item_key, fields_json)
                 SELECT ?1, 0, item_key, fields_json FROM extracted_items WHERE run_id = ?2",
                &[
                    SqlParam::Text(run_id.clone()),
                    SqlParam::Text(cp_parent.clone()),
                ],
            )?;
            db.execute(
                "INSERT INTO feed_cruise_drills (
                    run_id, drill_seq, card_key, layer_kind, entry_anchor_scroll_y,
                    exit_scroll_y, anchor_restored, slide_count, comment_count, detail_keys_json, created_at_ms
                 )
                 SELECT ?1, drill_seq, card_key, layer_kind, entry_anchor_scroll_y,
                        exit_scroll_y, anchor_restored, slide_count, comment_count, detail_keys_json, created_at_ms
                 FROM feed_cruise_drills WHERE run_id = ?2 ORDER BY drill_row_id ASC",
                &[
                    SqlParam::Text(run_id.clone()),
                    SqlParam::Text(cp_parent.clone()),
                ],
            )?;
            carried_items = db.query_i64(
                "SELECT COUNT(*) FROM extracted_items WHERE run_id = ?1",
                &[SqlParam::Text(run_id.clone())],
            )?;
            carried_feed_cards = db.query_i64(
                "SELECT COUNT(*) FROM extracted_items WHERE run_id = ?1 AND item_key LIKE 'card:%'",
                &[SqlParam::Text(run_id.clone())],
            )?;
            carried_drills = db.query_i64(
                "SELECT COUNT(*) FROM feed_cruise_drills WHERE run_id = ?1 AND anchor_restored = 1",
                &[SqlParam::Text(run_id.clone())],
            )?;
        }
        for cond in &goal.conditions {
            let pre_satisfied = resumed_satisfied_ids.contains(&cond.cond_id);
            let init_count = if pre_satisfied {
                cond.target_count
            } else if cond.cond_kind == "extract_items" {
                let base = if cond.slot_name == "feed_card" { carried_feed_cards } else { carried_items };
                base.min(cond.target_count)
            } else if cond.cond_kind == "drill_cards" {
                carried_drills.min(cond.target_count)
            } else {
                0
            };
            let init_status = if pre_satisfied
                || (matches!(cond.cond_kind.as_str(), "extract_items" | "drill_cards") && init_count >= cond.target_count)
            {
                "satisfied"
            } else {
                "pending"
            };
            let init_evidence = if init_status == "satisfied" {
                format!("resumed_from:{}", effective_parent)
            } else {
                String::new()
            };
            db.execute_one(
                "INSERT INTO goal_ledger (
                    run_id, cond_id, cond_kind, slot_name, expected_value,
                    target_count, current_count, required, status, evidence
                ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
                &[
                    SqlParam::Text(run_id.clone()),
                    SqlParam::Text(cond.cond_id.clone()),
                    SqlParam::Text(cond.cond_kind.clone()),
                    SqlParam::Text(cond.slot_name.clone()),
                    SqlParam::Text(cond.expected_value.clone()),
                    SqlParam::Int(cond.target_count),
                    SqlParam::Int(init_count),
                    SqlParam::Int(if cond.required { 1 } else { 0 }),
                    SqlParam::Text(init_status.to_string()),
                    SqlParam::Text(init_evidence),
                ],
            )?;
        }
        db.exec_batch("COMMIT;")
    };
    if let Err(e) = create_episode() {
        return finish(
            None,
            json!({"ok":false,"errorCode":"EPISODE_INSERT_ERROR","message":e}),
            1,
            Err(e),
            None,
        );
    }
    let output = match search {
        Some((limit, compact)) => ItemOutput::Inline { limit, compact, db_path: Some(&paths.db_path) },
        None if inline => ItemOutput::Inline { limit: 200, compact: false, db_path: None },
        None => ItemOutput::None,
    };
    let (exit, mut body, run_chips) = match &release.model {
        Err(e) => {
            let code = "POLICY_MODEL_INVALID";
            let result = set_episode_status(&db, &run_id, "Rejected", code, 0, 0, 0, false);
            let status = result.and_then(|_| record_error(&db, &run_id, code));
            return finish(
                Some(run_id.clone()),
                json!({"ok":false,"runId":run_id,"errorCode":code,"message":e}),
                1,
                write.and(status),
                None,
            );
        }
        Ok(model) => execute_episode(&db, &paths, &goal, model, &teacher_cfg, &run_id, &verified_profile, profile_tier, output),
    };
    let mut saved = write;
    if body["errorCode"] == "EVIDENCE_WRITE_ERROR" {
        saved = Err(body["message"].to_string())
    }
    if exit != EXIT_OK {
        let code = body["errorCode"]
            .as_str()
            .or_else(|| body["observationFailure"]["errorCode"].as_str())
            .or_else(|| body["stopReason"].as_str())
            .unwrap_or("OBSERVATION_INCOMPLETE")
            .to_owned();
        saved = saved.and(record_error(&db, &run_id, &code));
        body["errorCode"] = json!(code);
    }
    if saved.is_ok() && browser_memory::episode(&db, &paths.db_path, &run_id, true).is_err() {
        eprintln!(
            r#"{{"errorCode":"MEMORY_INDEX_WRITE_ERROR","recovery":"memory --split {} --rebuild"}}"#,
            goal.split_bucket
        );
    }
    if saved.is_ok() {
        if let Err(err) = browser_flywheel::compact_flywheel_incomplete_growth(
            &db,
            Some(&paths.db_path),
            None,
            None,
            Some(&run_id),
            false,
        ) {
            eprintln!(
                "{{\"errorCode\":\"FLYWHEEL_COMPACT_WARN\",\"message\":{}}}",
                escape_json_str(&err)
            );
        }
    }
    finish(Some(run_id), body, exit, saved, run_chips.as_ref())
}
fn record_error(db: &BrowserDb, id: &str, code: &str) -> Result<(), String> {
    db.execute_one(
        "UPDATE episodes SET error_code=?1 WHERE run_id=?2",
        &[SqlParam::Text(code.into()), SqlParam::Text(id.into())],
    )
    .map(|_| ())
}
fn execute_episode(
    db: &BrowserDb,
    paths: &ResolvedPaths,
    goal: &ParsedGoalSpec,
    bound_model: &nnbin::Model,
    teacher_cfg: &browser_teacher::TeacherConfig,
    run_id: &str,
    verified_profile: &str,
    profile_tier: browser_tables::ProfileTier,
    output: ItemOutput<'_>,
) -> (i32, Value, Option<browser_modular_chips::BrowserChipBundle>) {
    let failure = |code: &str, message: String| {
        (
            EXIT_USAGE_OR_ERROR,
            json!({"ok":false,"runId":run_id,"errorCode":code,"message":message}),
            None,
        )
    };
    let startup_failure = |phase: &str, code: &str, message: &str| {
        if let Err(e) =
            record_observation_failure(db, run_id, phase, code, "OBSERVATION_INCOMPLETE", 0, 0, 0)
        {
            return failure("EVIDENCE_WRITE_ERROR", e);
        }
        (
            EXIT_UNACHIEVABLE_OR_PAUSED,
            json!({"ok":false,"runId":run_id,"status":"Unachievable","errorCode":code,"message":message,"observationFailure":{"phase":phase,"errorCode":code}}),
            None,
        )
    };
    let origin = extract_url_origin(&goal.url);
    let is_local_or_mock_fixture = goal.url.starts_with("file://")
        || extract_url_host(&goal.url).is_some_and(|h| is_loopback_host(&h))
        || std::env::var_os("FIXTURE").is_some()
        || std::env::var_os("NN_FIXTURE_URL").is_some();
    let enforce_pacing_cooldown = goal.kinematics_mode == "human_realtime"
        || (goal.kinematics_mode == "auto" && !is_local_or_mock_fixture);
    let initial_profile = match goal.pacing_override {
        Some(p) => p,
        None => match browser_tables::decide_pacing_profile(
            matches!(goal.status_condition, Some(StatusCondition::Trigger { .. })),
            goal.goal_kind == "page_read",
            goal.conditions.iter().any(|c| c.cond_kind == "fill_slot"),
        ) {
            Ok(p) => p,
            Err(e) => return failure("POLICY_TABLE_ERROR", e),
        },
    };
    if enforce_pacing_cooldown {
        match evaluate_origin_pacing_ledger(db, verified_profile, &origin, initial_profile) {
            Ok(browser_tables::OriginPacingDecision::RefuseCooldown) => {
                if let Err(e) = set_episode_status(
                    db,
                    run_id,
                    "PausedHuman",
                    "ORIGIN_RATE_COOLDOWN_ACTIVE",
                    0,
                    0,
                    0,
                    true,
                ) {
                    return failure("EVIDENCE_WRITE_ERROR", e);
                }
                if let Err(e) = mint_resume_checkpoint(
                    db,
                    run_id,
                    verified_profile,
                    profile_tier,
                    goal,
                    "ORIGIN_RATE_COOLDOWN_ACTIVE",
                    &goal.url,
                    goal.initial_scroll_y,
                    1,
                ) {
                    return failure("EVIDENCE_WRITE_ERROR", e);
                }
                return match project_trace(db, run_id, output)
                    .and_then(|s| serde_json::from_str(&s).map_err(|e| e.to_string()))
                {
                    Ok(body) => (EXIT_UNACHIEVABLE_OR_PAUSED, body, None),
                    Err(e) => failure("TRACE_ERROR", e),
                };
            }
            Ok(_) => {}
            Err(e) => return failure("EVIDENCE_WRITE_ERROR", e),
        }
    }
    let mut driver = match browser_release::driver(paths.driver_path.as_deref())
        .and_then(|p| BrowserDriverGuard::spawn(&p))
    {
        Ok(d) => d,
        Err(e) => return startup_failure("DRIVER_SPAWN", "DRIVER_SPAWN_ERROR", &e),
    };

    let raw = parse_json(&goal.raw_json).expect("validated goal");
    let condition = match goal.conditions.as_slice() {
        [only] if only.required => Some(only.cond_kind.as_str()),
        _ => None,
    };
    driver.listing = match browser_tables::listing_route(&goal.url, &goal.goal_kind, condition,
        ["searchResults", "riskRecovery", "statusCondition", "whenAppears"].iter().any(|key| raw.field(key).is_some())
            || goal.follow_next_page || !goal.stop_before_pay || verified_profile == "media-default") {
        Ok(route) => route,
        Err(error) => return startup_failure("OPEN", "LISTING_POLICY_ERROR", &error),
    };
    let listing = driver.listing.as_ref().map(|_| json!({
        "ops": browser_tables::LISTING_OPS, "blockers": browser_tables::LISTING_BLOCKERS,
    }));
    // Declared article read scope is a pure table lookup on the exact landed origin and
    // article path. The driver only applies the declaration and reports the observation.
    let read_region = match goal.goal_kind.as_str() {
        "page_read" => match browser_tables::read_region(&goal.url) {
            Ok(region) => region,
            Err(error) => return startup_failure("OPEN", "READ_REGION_POLICY_ERROR", &error),
        },
        _ => None,
    };
    let read_region_json = read_region.as_ref().map(|region| json!({
        "region": region.region, "timestamp": region.timestamp,
    }));
    let open_req = format!(
        "{{\"cmd\":\"OPEN\",\"runId\":{},\"profileId\":{},\"profileTier\":{},\"initialScrollY\":{:.2},\"url\":{},\"statusTo\":{},\"listing\":{},\"readRegion\":{},\"goal\":{}}}",
        escape_json_str(&run_id),
        escape_json_str(&verified_profile),
        escape_json_str(profile_tier.as_str()),
        goal.initial_scroll_y,
        escape_json_str(&goal.url),
        goal.status_condition
            .as_ref()
            .map_or_else(|| "null".to_string(), StatusCondition::driver_target),
        listing.map_or(Value::Null, |v| v),
        read_region_json.map_or(Value::Null, |v| v),
        goal.raw_json
    );
    match driver.request(&open_req) {
        Ok(resp) if resp.field_bool("ok") == Some(true) => {}
        Ok(resp) => {
            let err_code = resp.field_str("errorCode").unwrap_or("OPEN_FAILED");
            let msg = resp
                .field_str("message")
                .unwrap_or("driver failed to open session");
            if err_code == "MISSING_ISOLATED_PROFILE" || err_code == "FORBIDDEN_DEFAULT_PROFILE" {
                if let Err(e) = set_episode_status(db, run_id, "Rejected", err_code, 0, 0, 0, false)
                {
                    return failure("EVIDENCE_WRITE_ERROR", e);
                }
                return (
                    EXIT_PROFILE_GATE_REFUSED,
                    json!({"ok":false,"runId":run_id,"status":"Rejected","errorCode":err_code,"message":msg}),
                    None,
                );
            }
            return startup_failure("OPEN", open_error(&resp), msg);
        }
        Err(e) => return startup_failure("OPEN", "DRIVER_IO_ERROR", &e),
    }

    let chip_bundle = match browser_modular_chips::should_enable_browser_chips(paths.explicit_chips, paths.explicit_model) {
        Ok(true) => match browser_modular_chips::BrowserChipBundle::load_from_dir(paths.chips_dir.clone(), paths.explicit_chips) {
            Ok(b) => Some(b),
            Err(e) => return failure("CHIP_BUNDLE_INVALID", e),
        },
        Ok(false) => None,
        Err(e) => return failure("POLICY_TABLE_ERROR", e),
    };
    let achieved = match run_steps(db, run_id, goal, profile_tier, bound_model, chip_bundle.as_ref(), teacher_cfg, &mut driver) {
        Ok(achieved) => achieved,
        Err(error) => {
            // Preserve the original write failure even if the database remains unavailable.
            let status = db.execute_one(
                "UPDATE episodes SET status='Unachievable', stop_reason='EVIDENCE_WRITE_ERROR',
                 observation_complete=0, updated_at_ms=?1 WHERE run_id=?2",
                &[SqlParam::Int(now_ms()), SqlParam::Text(run_id.to_owned())],
            );
            let message = match status {
                Ok(_) => error,
                Err(reason) => format!("{}; recording failure: {}", error, reason),
            };
            return failure("EVIDENCE_WRITE_ERROR", message);
        }
    };
    if let Err(err) = label_unlabeled_decisions(db) {
        return failure("LABEL_WRITE_ERROR", err);
    }
    match project_trace(db, run_id, output)
        .and_then(|s| serde_json::from_str(&s).map_err(|e| e.to_string()))
    {
        Ok(body) => (
            if achieved {
                EXIT_OK
            } else {
                EXIT_UNACHIEVABLE_OR_PAUSED
            },
            body,
            chip_bundle,
        ),
        Err(e) => failure("TRACE_ERROR", e),
    }
}

fn run_search_read(
    engine: &str,
    query: &str,
    search_goal_json: &str,
    top: usize,
    read_top: usize,
    allow_loopback: bool,
    db_flag: Option<&str>,
) -> i32 {
    let start_ms = now_ms();
    let mut search_args = vec!["--goal".to_string(), search_goal_json.to_string()];
    if let Some(p) = db_flag {
        search_args.extend(["--db-path".to_string(), p.to_string()]);
    }
    let (search_code, search_run_id_opt, search_json_opt) =
        run_episode_internal(&search_args, false, Some((top, false)), None, true);
    let Some(search_run_id) = search_run_id_opt else {
        if let Some(out) = search_json_opt {
            println!("{}", out);
        }
        return search_code;
    };

    let paths = resolve_paths(db_flag, None, None);
    let db = match BrowserDb::open(&paths.db_path) {
        Ok(d) => d,
        Err(e) => {
            eprintln!("{{\"ok\":false,\"errorCode\":\"DB_OPEN_ERROR\",\"message\":{}}}", escape_json_str(&e));
            return EXIT_USAGE_OR_ERROR;
        }
    };

    let search_status = db.query(
        "SELECT status FROM episodes WHERE run_id = ?1",
        &[SqlParam::Text(search_run_id.clone())],
    ).ok().and_then(|r| r.first().map(|row| row[0].as_str().to_string()))
    .unwrap_or_else(|| "Unachievable".to_string());

    let search_val: serde_json::Value = search_json_opt
        .as_deref()
        .and_then(|s| serde_json::from_str(s).ok())
        .unwrap_or_else(|| serde_json::json!({}));
    let search_results = search_val
        .get("items")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();

    // Node 2: SelectTopK (dedup + up to K<=5)
    let mut seen_urls = HashSet::new();
    let mut selected_urls = Vec::new();
    for item in &search_results {
        if selected_urls.len() >= read_top {
            break;
        }
        let candidate_url = item
            .get("fieldsJson")
            .and_then(|v| v.as_str())
            .and_then(|s| serde_json::from_str::<serde_json::Value>(s).ok())
            .and_then(|f| f.get("key").and_then(|k| k.as_str()).map(|s| s.to_string()))
            .or_else(|| item.get("itemKey").and_then(|k| k.as_str()).map(|s| s.to_string()));
        if let Some(url) = candidate_url {
            if seen_urls.insert(url.clone()) {
                selected_urls.push(url);
            }
        }
    }

    // Node 3: ReadEachIsolated (per-URL isolated session, shared DB with parent_run_id)
    let mut pages = Vec::new();
    for url in selected_urls {
        if let Err(reason) = check_safe_read_url(&url, allow_loopback) {
            pages.push(serde_json::json!({
                "url": url,
                "runId": serde_json::Value::Null,
                "status": "unassessed",
                "reason": reason,
                "blockCount": 0,
                "excerpt": serde_json::Value::Null,
                "unassessedRegions": [],
                "refusalCount": 0
            }));
            continue;
        }
        let read_goal = serde_json::json!({
            "goalKind": "page_read",
            "profileId": "iso-search",
            "url": url,
            "maxChars": 12000,
            "ssrfGuard": !allow_loopback,
            "allowLoopbackFixture": allow_loopback,
            "conditions": [{ "id": "blocks", "kind": "extract_items", "targetCount": 60 }]
        });
        let mut read_args = vec!["--goal".to_string(), read_goal.to_string()];
        if let Some(p) = db_flag {
            read_args.extend(["--db-path".to_string(), p.to_string()]);
        }
        let (_read_code, read_run_id_opt, read_json_opt) =
            run_episode_internal(&read_args, false, None, Some(&search_run_id), true);
        let Some(read_run_id) = read_run_id_opt else {
            pages.push(serde_json::json!({
                "url": url,
                "runId": serde_json::Value::Null,
                "status": "unassessed",
                "reason": "EPISODE_START_FAILED",
                "blockCount": 0,
                "excerpt": serde_json::Value::Null,
                "unassessedRegions": [],
                "refusalCount": 0
            }));
            continue;
        };

        let ep_row = db.query(
            "SELECT status, stop_reason, refusal_count FROM episodes WHERE run_id = ?1",
            &[SqlParam::Text(read_run_id.clone())],
        ).ok().and_then(|r| r.into_iter().next());
        let (ep_status, stop_reason, refusal_count) = ep_row
            .map(|r| (r[0].as_str().to_string(), r[1].as_str().to_string(), r[2].as_i64()))
            .unwrap_or_else(|| ("Unachievable".to_string(), "EPISODE_MISSING".to_string(), 0));
        let obs_err = db.query(
            "SELECT error_code FROM observation_failures WHERE run_id = ?1",
            &[SqlParam::Text(read_run_id.clone())],
        ).ok().and_then(|r| r.into_iter().next().map(|row| row[0].as_str().to_string()));

        let read_val: serde_json::Value = read_json_opt
            .as_deref()
            .and_then(|s| serde_json::from_str(s).ok())
            .unwrap_or_else(|| serde_json::json!({}));
        let unassessed_regions = read_val
            .get("unassessedRegions")
            .cloned()
            .unwrap_or_else(|| serde_json::json!([]));

        let item_rows = db.query(
            "SELECT fields_json FROM extracted_items WHERE run_id = ?1 ORDER BY item_row_id ASC",
            &[SqlParam::Text(read_run_id.clone())],
        ).unwrap_or_default();
        let block_count = item_rows.len();
        let mut excerpt_parts = Vec::new();
        let mut total_excerpt_len = 0usize;
        for row in &item_rows {
            if let Ok(f) = serde_json::from_str::<serde_json::Value>(row[0].as_str()) {
                if let Some(txt) = f.get("text").and_then(|t| t.as_str()) {
                    let trimmed = txt.trim();
                    if !trimmed.is_empty() {
                        excerpt_parts.push(trimmed.to_string());
                        total_excerpt_len += trimmed.len() + 1;
                        if total_excerpt_len >= 500 {
                            break;
                        }
                    }
                }
            }
        }
        let excerpt = if excerpt_parts.is_empty() {
            serde_json::Value::Null
        } else {
            let joined = excerpt_parts.join("\n");
            let truncated: String = joined.chars().take(500).collect();
            serde_json::Value::String(truncated)
        };

        let page_status = match ep_status.as_str() {
            "Achieved" => "achieved",
            "PausedHuman" => "paused_human",
            _ => "unassessed",
        };
        let reason = if page_status == "achieved" {
            serde_json::Value::Null
        } else {
            let msg_reason = read_val.get("message").and_then(|m| m.as_str()).map(|s| s.to_string());
            let r = msg_reason
                .filter(|s| !s.is_empty())
                .or(obs_err)
                .unwrap_or_else(|| if stop_reason.is_empty() { "UNASSESSED".to_string() } else { stop_reason });
            serde_json::Value::String(r)
        };
        pages.push(serde_json::json!({
            "url": url,
            "runId": read_run_id,
            "status": page_status,
            "reason": reason,
            "blockCount": block_count,
            "excerpt": excerpt,
            "unassessedRegions": unassessed_regions,
            "refusalCount": refusal_count
        }));
    }

    // Node 4: MergeReport
    let duration_ms = (now_ms() - start_ms).max(0);
    let report = serde_json::json!({
        "ok": true,
        "query": query,
        "engine": engine,
        "searchRunId": search_run_id,
        "searchStatus": search_status,
        "searchResults": search_results,
        "pages": pages,
        "dbPath": paths.db_path.to_string_lossy(),
        "durationMs": duration_ms
    });
    println!("{}", report);
    if search_results.is_empty() && search_code != EXIT_OK {
        search_code
    } else {
        EXIT_OK
    }
}

fn run_feed_cruise(
    url_opt: Option<&str>,
    profile_id: &str,
    cards: usize,
    drill_top: usize,
    filter_kw: &str,
    max_slides: usize,
    comments_top: usize,
    max_steps: i64,
    resume_tok: Option<&str>,
    allow_loopback: bool,
    compact: bool,
    db_flag: Option<&str>,
) -> i32 {
    let start_ms = now_ms();
    let mut run_args = Vec::new();
    if let Some(u) = url_opt {
        let mut conds = vec![serde_json::json!({
            "id": "feed_cards",
            "kind": "extract_items",
            "slotName": "feed_card",
            "targetCount": cards,
            "required": true
        })];
        if drill_top > 0 {
            conds.push(serde_json::json!({
                "id": "drill_cards",
                "kind": "drill_cards",
                "slotName": "feed_card",
                "expectedValue": filter_kw,
                "targetCount": drill_top,
                "required": true
            }));
        }
        let goal = serde_json::json!({
            "goalKind": "feed_cruise",
            "profileId": profile_id,
            "sourceFamily": "browser:feed_cruise",
            "url": u,
            "maxSteps": max_steps,
            "allowNavBack": true,
            "ssrfGuard": true,
            "allowLoopbackFixture": allow_loopback,
            "cruiseSpec": {
                "cards": cards,
                "drillTop": drill_top,
                "filter": filter_kw,
                "maxSlides": max_slides,
                "commentsTop": comments_top
            },
            "conditions": conds
        });
        run_args.extend(["--goal".to_string(), goal.to_string()]);
    }
    if let Some(tok) = resume_tok {
        run_args.extend(["--resume-token".to_string(), tok.to_string()]);
    }
    if let Some(p) = db_flag {
        run_args.extend(["--db-path".to_string(), p.to_string()]);
    }
    let (exit_code, run_id_opt, raw_json_opt) =
        run_episode_internal(&run_args, false, None, None, true);
    let Some(run_id) = run_id_opt else {
        if let Some(out) = raw_json_opt {
            println!("{}", out);
        }
        return exit_code;
    };

    let paths = resolve_paths(db_flag, None, None);
    let db = match BrowserDb::open(&paths.db_path) {
        Ok(d) => d,
        Err(e) => {
            println!("{}", json!({"ok":false,"errorCode":"DB_OPEN_ERROR","message":e}));
            return EXIT_USAGE_OR_ERROR;
        }
    };
    let raw_body: Value = raw_json_opt
        .as_deref()
        .and_then(|s| serde_json::from_str(s).ok())
        .unwrap_or_else(|| json!({}));
    let ep_row = db
        .query(
            "SELECT status, stop_reason, profile_id, profile_tier, step_count, refusal_count, goal_json
             FROM episodes WHERE run_id = ?1",
            &[SqlParam::Text(run_id.clone())],
        )
        .ok()
        .and_then(|r| r.into_iter().next());
    let (ep_status, stop_reason, ep_profile, ep_tier, step_count, refusal_count, ep_goal_raw) = ep_row
        .map(|r| {
            (
                r[0].as_str().to_string(),
                r[1].as_str().to_string(),
                r[2].as_str().to_string(),
                r[3].as_str().to_string(),
                r[4].as_i64(),
                r[5].as_i64(),
                r[6].as_str().to_string(),
            )
        })
        .unwrap_or_else(|| {
            (
                "Unachievable".to_string(),
                "EPISODE_MISSING".to_string(),
                profile_id.to_string(),
                "Tier0_Ephemeral".to_string(),
                0,
                0,
                String::new(),
            )
        });
    let parsed_ep_goal = parse_goal_spec(&ep_goal_raw).ok();
    let eff_max_slides = parsed_ep_goal
        .as_ref()
        .and_then(|g| g.cruise_spec.as_ref().map(|c| c.max_slides))
        .unwrap_or(max_slides);
    let eff_comments_top = parsed_ep_goal
        .as_ref()
        .and_then(|g| g.cruise_spec.as_ref().map(|c| c.comments_top))
        .unwrap_or(comments_top);
    let eff_url = parsed_ep_goal
        .as_ref()
        .map(|g| g.url.clone())
        .or_else(|| url_opt.map(str::to_string))
        .unwrap_or_default();
    let eff_filter = parsed_ep_goal
        .as_ref()
        .and_then(|g| g.cruise_spec.as_ref().map(|c| c.filter.clone()))
        .unwrap_or_else(|| filter_kw.to_string());

    let item_rows = db
        .query(
            "SELECT item_key, fields_json FROM extracted_items WHERE run_id = ?1 ORDER BY item_row_id ASC",
            &[SqlParam::Text(run_id.clone())],
        )
        .unwrap_or_default();
    let mut item_by_key: HashMap<String, Value> = HashMap::new();
    let mut card_list: Vec<Value> = Vec::new();
    for row in &item_rows {
        let k = row[0].as_str().to_string();
        let parsed_fields = serde_json::from_str::<Value>(row[1].as_str())
            .unwrap_or_else(|_| json!({"raw": row[1].as_str()}));
        if k.starts_with("card:") {
            if compact {
                card_list.push(json!({
                    "cardKey": k,
                    "title": parsed_fields.get("title").or_else(|| parsed_fields.get("label")).cloned().unwrap_or(Value::Null)
                }));
            } else {
                card_list.push(json!({
                    "cardKey": k,
                    "fields": parsed_fields
                }));
            }
        }
        item_by_key.insert(k, parsed_fields);
    }

    let drill_rows = db
        .query(
            "SELECT drill_seq, card_key, layer_kind, entry_anchor_scroll_y, exit_scroll_y,
                    anchor_restored, detail_keys_json
             FROM feed_cruise_drills WHERE run_id = ?1 ORDER BY drill_row_id ASC",
            &[SqlParam::Text(run_id.clone())],
        )
        .unwrap_or_default();
    let mut seen_drilled_cards: HashSet<String> = HashSet::new();
    let mut duplicate_drill_count = 0usize;
    let mut anchor_loss_count = 0usize;
    let mut drilled_posts: Vec<Value> = Vec::new();
    for dr in &drill_rows {
        let seq = dr[0].as_i64();
        let ckey = dr[1].as_str().to_string();
        let lkind = dr[2].as_str().to_string();
        let entry_y = dr[3].as_f64();
        let exit_y = dr[4].as_f64();
        let restored = dr[5].as_i64() != 0;
        if !seen_drilled_cards.insert(ckey.clone()) {
            duplicate_drill_count += 1;
        }
        if !restored {
            anchor_loss_count += 1;
        }
        let dkeys: Vec<String> =
            serde_json::from_str(dr[6].as_str()).unwrap_or_default();
        let mut slides = Vec::new();
        let mut comments = Vec::new();
        let mut detail_blocks = Vec::new();
        for dk in dkeys {
            let val = item_by_key.get(&dk).cloned().unwrap_or_else(|| json!({"key": dk}));
            if dk.starts_with("slide:") {
                if slides.len() < eff_max_slides {
                    slides.push(val);
                }
            } else if dk.starts_with("comment:") {
                if comments.len() < eff_comments_top {
                    comments.push(val);
                }
            } else {
                detail_blocks.push(val);
            }
        }
        drilled_posts.push(json!({
            "drillSeq": seq,
            "cardKey": ckey,
            "layerKind": lkind,
            "entryAnchorScrollY": entry_y,
            "exitScrollY": exit_y,
            "anchorRestored": restored,
            "slideCount": slides.len(),
            "commentCount": comments.len(),
            "slides": slides,
            "comments": comments,
            "detailBlocks": detail_blocks
        }));
    }

    let ok = exit_code == EXIT_OK && ep_status == "Achieved";
    let resume_token_val = raw_body.get("resumeToken").cloned().unwrap_or(Value::Null);
    let mut report = json!({
        "schema": "nnanything.nn-browser.feed-cruise.v1",
        "workflowId": "browser-feed-cruise@0.1.0",
        "ok": ok,
        "status": ep_status,
        "stopReason": stop_reason,
        "runId": run_id,
        "profileId": ep_profile,
        "profileTier": ep_tier,
        "url": eff_url,
        "filter": eff_filter,
        "stepCount": step_count,
        "refusalCount": refusal_count,
        "cardsCount": card_list.len(),
        "drilledCount": drilled_posts.iter().filter(|p| p["anchorRestored"] == true).count(),
        "anchorLossCount": anchor_loss_count,
        "duplicateDrillCount": duplicate_drill_count,
        "cards": card_list,
        "drilledPosts": drilled_posts,
        "resumeToken": resume_token_val,
        "dbPath": paths.db_path.to_string_lossy(),
        "durationMs": (now_ms() - start_ms).max(0)
    });
    if !ok {
        let err_code = raw_body
            .get("errorCode")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| if stop_reason.is_empty() { "UNACHIEVABLE" } else { &stop_reason });
        report["errorCode"] = json!(err_code);
    }
    println!("{}", report);
    exit_code
}

// The pause remains terminal. Only OBSERVE is legal here, even after clearance.
fn observe_risk_release(db: &BrowserDb, run_id: &str, step: i64, driver: &mut BrowserDriverGuard,
                        initial: &Option<RecoveryWitness>, timeout_ms: u64) -> Result<RiskObservation, String> {
    use std::time::Instant;
    use RiskObservation::*;
    let Some(first) = initial else { return Ok(Unconfirmed) };
    let anchor_was_absent = first.same_site && first.foreground && first.count==0;
    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    let mut stable: Option<(RecoveryWitness, i64, Instant)> = None;
    let mut result = Active;
    let mut watch_ms = 0;
    while Instant::now() < deadline {
        let request = format!(r#"{{"cmd":"OBSERVE","watchMs":{}}}"#,watch_ms);
        let response = match driver.request(&request) {
            Ok(v) if v.field_bool("ok")==Some(true) => v,
            _ => return Ok(Unconfirmed),
        };
        let Some(next) = response.field("frame").and_then(|v| parse_driver_frame(v).ok())
            else { return Ok(Unconfirmed) };
        persist_frame_and_elements(db,run_id,step,&next)?;
        let f = &next.frame;
        result = if f.has_captcha_barrier { Active } else { Unconfirmed };
        let clear = anchor_was_absent && !f.has_captcha_barrier && !f.has_auth_barrier && !f.has_payment_barrier &&
            !f.has_blocking_modal && !f.visual_loading && f.inflight_mutations==0 &&
            !f.unassessed_blocking_gap && f.unassessed_count==0;
        if let Some(w) = next.recovery.filter(|w| clear && w.count==1 && w.same_site && w.foreground) {
            match &stable {
                Some((prior,rev,since)) if prior.doc==w.doc && prior.revision==w.revision && f.frame_rev>*rev => {
                    if w.observed_ms.saturating_sub(prior.observed_ms)>=RECOVERY_STABLE_MS as i64 &&
                        since.elapsed()>=Duration::from_millis(RECOVERY_STABLE_MS) && Instant::now()<=deadline {
                        return Ok(Cleared);
                    }
                }
                _ => stable=Some((w,f.frame_rev,Instant::now())),
            }
        } else { stable=None; }
        watch_ms = RECOVERY_STABLE_MS.min(deadline.saturating_duration_since(Instant::now()).as_millis() as u64);
        if watch_ms==0 { break; }
    }
    Ok(result)
}

fn run_steps(
    db: &BrowserDb,
    run_id: &str,
    goal: &ParsedGoalSpec,
    profile_tier: browser_tables::ProfileTier,
    bound_model: &nnbin::Model,
    modular_chips: Option<&browser_modular_chips::BrowserChipBundle>,
    teacher_cfg: &browser_teacher::TeacherConfig,
    driver: &mut BrowserDriverGuard,
) -> Result<bool, String> {
    let observe = browser_chips::OBSERVE.as_ref().map_err(Clone::clone)?;
    let decisions = browser_chips::decisions()?;
    let scoped_auth_allowed = profile_tier.allows_scoped_auth()
        && !matches!(goal.goal_kind.as_str(), "page_read" | "web_search");
    set_episode_status(db, run_id, "Observing", "", 0, 0, 0, true)?;
    let mut step_idx = 0i64;
    let mut refusal_count = 0i64;
    let mut consecutive_waits = 0i64;
    let mut cached_after_frame: Option<(i64, ParsedDriverFrame)> = None;
    let mut first_edge = None;
    let mut attempted = false;
    let mut expired = false;
    let mut timed_out = false;
    let trigger=matches!(goal.status_condition,Some(StatusCondition::Trigger{..}));

    struct ActiveCruiseDrill {
        card_key: String,
        layer_kind: String,
        entry_scroll_y: f64,
        in_same_tab_detail: bool,
        detail_doc_epoch: i64,
        slide_count: usize,
        comment_count: usize,
        detail_scroll_count: usize,
        detail_keys: Vec<String>,
        last_carousel_click_slides: Option<usize>,
    }
    let mut active_drill: Option<ActiveCruiseDrill> = None;
    let prior_drill_rows = if goal.cruise_spec.is_some() {
        db.query(
            "SELECT card_key FROM feed_cruise_drills WHERE run_id = ?1 ORDER BY drill_row_id ASC",
            &[SqlParam::Text(run_id.to_string())],
        )
        .unwrap_or_default()
    } else {
        Vec::new()
    };
    let mut drill_seq = prior_drill_rows.len() as i64;
    let mut drilled_card_keys: HashSet<String> = prior_drill_rows
        .into_iter()
        .map(|r| r[0].as_str().to_string())
        .collect();
    let mut pre_filter_stale_keys: HashSet<String> = HashSet::new();
    let mut armed_wait_steps = 0i64;
    let mut stream_stall_windows = 0i64;

    loop {
        let incomplete = |phase: &str, code: &str, step, refusals| {
            let reason = if phase == "OBSERVE" && code != "DRIVER_IO_ERROR" { code } else { "OBSERVATION_INCOMPLETE" };
            record_observation_failure(db,run_id,phase,code,reason,step,refusals,consecutive_waits)?;
            Ok(false)
        };
        // 1. OBSERVE_VIEWPORT (reuse post-action frame if already freshly sampled!)
        let mut retries=0;
        let (before_frame_id, before_parsed) = loop {
          let pair=if let Some(pair) = cached_after_frame.take() {
            pair
        } else {
            let request=if retries==0 { r#"{"cmd":"OBSERVE"}"# } else { r#"{"cmd":"OBSERVE","watchMs":1000}"# };
            let obs_resp = match driver.request(request) {
                Ok(v) if v.field_bool("ok") == Some(true) => v,
                Ok(v) => {
                    let reason = v
                        .field_str("errorCode")
                        .unwrap_or("OBSERVATION_INCOMPLETE");
                    return incomplete("OBSERVE", driver_error_code(reason), step_idx, refusal_count);
                }
                Err(_) => return incomplete("OBSERVE","DRIVER_IO_ERROR", step_idx, refusal_count),
            };
            let Some(mut parsed) = obs_resp.field("frame").and_then(|v| parse_driver_frame(v).ok()) else {
                return incomplete("FRAME_PARSE","INVALID_FRAME", step_idx, refusal_count);
            };
            parsed.frame.scoped_auth_allowed = scoped_auth_allowed;
            let fid = persist_frame_and_elements(db, run_id, step_idx, &parsed)?;
            (fid, parsed)
          };
          match observe.run(&pair.1, browser_chips::Observation::Frame {
              conditional: goal.status_condition.is_some(), retries,
          })? {
            "use" => break pair,
            "watch" => retries+=1,
            "unknown" => return incomplete("OBSERVE","EMPTY_VIEWPORT",step_idx,refusal_count),
            _ => unreachable!(),
          }
        };

        let obs_complete = !before_parsed.frame.unassessed_blocking_gap
            && !before_parsed.frame.has_captcha_barrier;
        let ledger = refresh_goal_ledger_from_observation(db, run_id, &before_parsed, goal, None)?;
        let (history_by_elem, global_no_effect_ops) = load_attempt_history(db, before_parsed.frame.doc_epoch, run_id)?;
        let mut collected_item_keys = load_collected_keys(db, run_id)?;
        let filter_prereqs_pending = goal.require_fresh_results_after_filter
            && ledger.iter().any(|c| {
                c.required
                    && matches!(c.cond_kind.as_str(), "fill_slot" | "click_target")
                    && c.status != "satisfied"
            });
        if filter_prereqs_pending {
            for el in &before_parsed.elements {
                if el.surface_kind == "item" && !el.item_key.is_empty() {
                    pre_filter_stale_keys.insert(el.item_key.clone());
                }
            }
        }
        if goal.require_fresh_results_after_filter {
            collected_item_keys.extend(pre_filter_stale_keys.iter().cloned());
        }

        set_episode_status(
            db,
            run_id,
            "Deciding",
            "",
            step_idx,
            refusal_count,
            consecutive_waits,
            obs_complete,
        )?;

        // 2. Enumerate pure-viewport candidates & score with bound NNBIN001 policy MLP
        let cruise_ctx = goal.cruise_spec.as_ref().map(|cs| browser_features::FeedCruiseContext {
            max_slides: cs.max_slides,
            comments_top: cs.comments_top,
            drilled_card_keys: drilled_card_keys.clone(),
            in_same_tab_detail: active_drill.as_ref().is_some_and(|d| d.in_same_tab_detail),
            active_post_slides: active_drill.as_ref().map_or(0, |d| d.slide_count),
            active_post_comments: active_drill.as_ref().map_or(0, |d| d.comment_count),
            detail_scroll_count: active_drill.as_ref().map_or(0, |d| d.detail_scroll_count),
            last_carousel_click_slides: active_drill.as_ref().and_then(|d| d.last_carousel_click_slides),
        });
        let has_lifecycle_features = goal.require_zero_validation_errors
            || goal.require_fresh_results_after_filter
            || before_parsed.stream_active
            || ledger.iter().any(|c| c.cond_kind == "await_stream")
            || goal.cond_meta.values().any(|m| {
                m.wait_for_enabled
                    || m.sustained_witness
                    || m.repair_value.is_some()
                    || m.attachment_id.is_some()
                    || m.require_artifact_bytes
            });
        let non_armed_prereqs_pending = ledger.iter().any(|c| {
            c.required
                && c.status != "satisfied"
                && matches!(c.cond_kind.as_str(), "fill_slot" | "click_target")
                && !goal.cond_meta.get(&c.cond_id).is_some_and(|m| m.wait_for_enabled)
        });
        let mut max_armed_budget = 0i64;
        let mut armed_edge_waiting = false;
        if !non_armed_prereqs_pending {
            for c in &ledger {
                if c.cond_kind == "click_target" && c.status != "satisfied" {
                    if let Some(m) = goal.cond_meta.get(&c.cond_id).filter(|m| m.wait_for_enabled) {
                        let disabled_visible = before_parsed.elements.iter().any(|el| {
                            el.exposure_state == "exposed"
                                && !el.enabled
                                && browser_features::click_matches(&el.visible_label, &c.expected_value, el.in_modal)
                        });
                        if disabled_visible {
                            armed_edge_waiting = true;
                            max_armed_budget = max_armed_budget.max(m.max_armed_waits);
                        }
                    }
                }
            }
        }
        let cascade_click_missing = ledger.iter().any(|c| {
            c.required
                && c.cond_kind == "click_target"
                && c.status != "satisfied"
                && !c.expected_value.trim().is_empty()
                && !before_parsed.elements.iter().any(|el| {
                    el.exposure_state == "exposed"
                        && browser_features::click_matches(&el.visible_label, &c.expected_value, el.in_modal)
                })
        });
        let mut deferred_commit_targets: Vec<String> = Vec::new();
        for (idx, c) in ledger.iter().enumerate() {
            if c.cond_kind == "click_target"
                && c.status != "satisfied"
                && !c.expected_value.trim().is_empty()
                && goal
                    .cond_meta
                    .get(&c.cond_id)
                    .is_some_and(|m| m.slot_role == Some(browser_tables::SlotRole::CommitTrigger))
                && ledger[..idx]
                    .iter()
                    .any(|prev| prev.required && prev.status != "satisfied")
            {
                deferred_commit_targets.push(c.expected_value.clone());
            }
        }
        let monotonic_stream_active = before_parsed.stream_active
            || ledger.iter().any(|c| c.cond_kind == "await_stream" && c.status != "satisfied");
        let active_slot_role = ledger
            .iter()
            .find(|c| c.status != "satisfied" && c.cond_kind == "fill_slot")
            .or_else(|| ledger.iter().find(|c| c.status != "satisfied" && c.cond_kind == "click_target"))
            .and_then(|c| goal.cond_meta.get(&c.cond_id))
            .and_then(|m| m.slot_role);
        let active_click_meta = ledger
            .iter()
            .find(|c| c.status != "satisfied" && c.cond_kind == "click_target")
            .and_then(|c| goal.cond_meta.get(&c.cond_id));
        let active_click_attachment = active_click_meta.is_some_and(|m| {
            m.attachment_id.is_some() || m.slot_role == Some(browser_tables::SlotRole::AttachmentTrigger)
        });
        let active_click_artifact = active_click_meta.is_some_and(|m| m.require_artifact_bytes);
        let active_click_sustained = active_click_meta.is_some_and(|m| m.sustained_witness);
        let active_click_armed = active_click_meta.is_some_and(|m| m.wait_for_enabled);
        let prefer_media_card = goal.prefer_card_style.as_deref() == Some("media_rich");
        let prefer_compact_card = goal.prefer_card_style.as_deref() == Some("compact_direct");
        let has_chip_intent = active_slot_role.is_some()
            || active_click_attachment
            || active_click_artifact
            || active_click_sustained
            || active_click_armed
            || prefer_media_card
            || prefer_compact_card;
        let lifecycle_ctx = (has_lifecycle_features
            || has_chip_intent
            || cascade_click_missing
            || !deferred_commit_targets.is_empty())
        .then(|| browser_features::LifecycleContext {
            validation_error_count: before_parsed.validation_error_count,
            require_zero_validation_errors: goal.require_zero_validation_errors,
            block_extract_until_prereqs: filter_prereqs_pending,
            armed_edge_waiting,
            armed_wait_budget_open: armed_wait_steps < max_armed_budget,
            monotonic_stream_active,
            stream_stall_cap_reached: stream_stall_windows >= browser_tables::MAX_STREAM_STALL_WINDOWS,
            cascade_click_missing,
            deferred_commit_targets,
            active_slot_role,
            active_click_attachment,
            active_click_artifact,
            active_click_sustained,
            active_click_armed,
            prefer_media_card,
            prefer_compact_card,
        });
        let ctx = DecisionContext {
            step_idx,
            max_steps: goal.max_steps,
            refusal_count,
            consecutive_waits,
            stop_before_pay: goal.stop_before_pay,
            allow_nav_back: goal.allow_nav_back,
            submit_on_enter: goal.submit_on_enter,
            frame: before_parsed.frame.clone(),
            elements: before_parsed.elements.iter()
                .filter(|el| goal.follow_next_page || el.surface_kind != "next_page")
                .filter(|el| goal.load_more || el.surface_kind != "load_more")
                .cloned().collect(),
            ledger,
            collected_item_keys,
            history_by_elem,
            global_no_effect_ops,
            cruise: cruise_ctx,
            lifecycle: lifecycle_ctx,
        };
        let restriction = if let Some(rule) = &goal.status_condition {
            let edge = before_parsed.edge.as_ref().filter(|e| {
                let source=match rule {
                    StatusCondition::Trigger {source:Some(label),..} => Some(label),
                    _ => None,
                };
                if e.relation.is_none() && source.is_none() { return true; }
                let Some(target)=before_parsed.elements.iter().find(|el|el.elem_key==e.target) else { return false };
                if let Some(label)=source {
                    if target.container_elem_key.is_empty() {return false;}
                    let mut statuses=before_parsed.elements.iter().filter(|el|
                        el.container_elem_key==target.container_elem_key && el.role=="status" && el.exposure_state=="exposed");
                    match (statuses.next(),e.source_key.as_deref()) {
                        (None,None) if e.value.as_deref()==Some("statusAbsent") => (),
                        (Some(a),Some(key)) if key!=e.target && a.elem_key==key && &a.visible_label==label &&
                            e.value.as_deref()!=Some("statusAbsent") && statuses.next().is_none() => (),
                        _ => return false,
                    }
                }
                let mut buttons=before_parsed.elements.iter().filter(|el|
                    el.container_elem_key==target.container_elem_key && el.tag=="button" &&
                    el.exposure_state=="exposed" && el.visible_label==goal.conditions[0].expected_value);
                buttons.next().is_some_and(|el|el.elem_key==e.target) && buttons.next().is_none()
            });
            let proof_seen = ctx.ledger.iter().any(|c| c.cond_kind == "reach_text" && c.status == "satisfied");
            let decision = if timed_out {browser_tables::StatusDecision::Timeout} else {
                status_decision(rule, first_edge.as_ref(), edge, consecutive_waits, attempted, expired, proof_seen)
            };
            Some((decision, edge.map_or("", |e| e.target.as_str()).to_owned()))
        } else { None };
        let has_restriction = restriction.is_some();
        let request = browser_chips::Decision {
            context: ctx, armed: trigger && step_idx == 0, restriction, model: bound_model,
        };
        let (candidates, mut chosen_idx) = decisions.run(&request, browser_chips::Stage::Start)?;
        let ctx = request.context;
        let mut step_model_digest = bound_model.digest.clone();
        let mut teacher_pacing_override: Option<browser_tables::PacingProfile> = None;
        if !has_restriction {
            if let Some((chip_idx, chip_wire, chip_digest)) =
                browser_modular_chips::maybe_rank_with_modular_chip(modular_chips, &ctx, &candidates)?
            {
                chosen_idx = chip_idx;
                step_model_digest = format!("{chip_wire}:{chip_digest}");
            }
            let (t_out, routed_wire) = browser_teacher::maybe_consult_teacher(
                teacher_cfg,
                modular_chips,
                &goal.goal_kind,
                &ctx,
                &candidates,
                chosen_idx,
            )?;
            if t_out.escalated {
                chosen_idx = t_out.chosen_idx;
                let base_digest = step_model_digest
                    .split_once(':')
                    .filter(|(w, _)| w.starts_with("op-"))
                    .map_or(step_model_digest.as_str(), |(_, d)| d);
                if t_out.accepted {
                    teacher_pacing_override = t_out.pacing_override;
                    step_model_digest = format!("teacher_ok:{routed_wire}:{base_digest}");
                } else {
                    let fc = t_out.failure_code.unwrap_or("fallback");
                    step_model_digest = format!("teacher_fb:{fc}:{routed_wire}:{base_digest}");
                }
            }
        }
        if goal.status_condition.is_some() && step_idx == 0 {
            first_edge = before_parsed.edge;
        }
        let chosen: ActionCandidate = candidates[chosen_idx].clone();
        let candidates_json = serialize_candidates_json(&candidates);

        let decision_id=db.execute_one(
            "INSERT INTO decision_steps (
                run_id, step_idx, frame_id, source_family, layout_family_hash, split_bucket, is_anchor,
                bound_model_digest, chosen_idx, chosen_op, chosen_elem_key,
                candidates_json, gold_idx, label_status, label_reason
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0, ?7, ?8, ?9, ?10, ?11, -1, ?12, '')",
            &[
                SqlParam::Text(run_id.to_string()),
                SqlParam::Int(step_idx),
                SqlParam::Int(before_frame_id),
                SqlParam::Text(goal.source_family.clone()),
                SqlParam::Text(goal.layout_family_hash.clone()),
                SqlParam::Text(goal.split_bucket.clone()),
                SqlParam::Text(step_model_digest),
                SqlParam::Int(chosen_idx as i64),
                SqlParam::Text(chosen.op.as_str().to_string()),
                SqlParam::Text(chosen.target_elem_key.clone()),
                SqlParam::Text(candidates_json),
                SqlParam::Text(if goal.status_condition.is_some() ||
                    (goal.recovery_ms.is_some() && before_parsed.frame.has_captcha_barrier) {
                    "rule_proposed"
                } else { "unlabeled" }.into()),
            ],
        )?;

        // 3. Check terminal operators
        if chosen.op.is_terminal() {
            let bottom_stop = goal.goal_kind == "page_read"
                && ctx.ledger.iter().any(|c| c.status == "satisfied_at_bottom");
            let empty_read = goal.goal_kind == "page_read"
                && ctx.ledger.iter().all(|c| c.current_count == 0)
                && ctx.frame.scroll_y >= ctx.frame.max_scroll_y - 2.0
                && !ctx.frame.visual_loading;
            let (term_state, stop_reason) = match chosen.op {
                BrowserOp::StopAchieved if bottom_stop => ("Achieved", "PAGE_BOTTOM_REACHED"),
                BrowserOp::StopAchieved => ("Achieved", "GOAL_ACHIEVED"),
                BrowserOp::PauseNeedsHuman if before_parsed.frame.has_captcha_barrier => {
                    let risk = match goal.recovery_ms {
                        Some(ms) => observe_risk_release(db,run_id,step_idx,driver,&before_parsed.recovery,ms)?,
                        None => RiskObservation::Active,
                    };
                    let reason = risk.reason();
                    if reason != "RISK_CONTROL_CLEARED" {
                        record_origin_pacing_step(
                            db,
                            &goal.profile_id,
                            &extract_url_origin(&goal.url),
                            step_idx == 0,
                            true,
                            true,
                        )?;
                    }
                    ("PausedHuman", reason)
                }
                BrowserOp::PauseNeedsHuman
                    if goal.goal_kind == "page_read"
                        && (before_parsed.frame.has_auth_barrier
                            || before_parsed.frame.has_payment_barrier) =>
                {
                    ("PausedHuman", "HUMAN_HANDOFF_REQUIRED")
                }
                BrowserOp::PauseNeedsHuman if empty_read => ("Unachievable", "EMPTY_CONTENT"),
                BrowserOp::StopUnachievable if empty_read => ("Unachievable", "EMPTY_CONTENT"),
                BrowserOp::PauseNeedsHuman => ("PausedHuman", "HUMAN_HANDOFF_REQUIRED"),
                _ => ("Unachievable", chosen.gate_reason.as_str()),
            };
            set_episode_status(
                db,
                run_id,
                term_state,
                stop_reason,
                step_idx + 1,
                refusal_count,
                consecutive_waits,
                obs_complete && !matches!(stop_reason, "EDGE_UNKNOWN" | "WAIT_LIMIT_REACHED" | "WAIT_SOURCE_MISSING" | "TRIGGER_TIMEOUT"),
            )?;
            if term_state == "PausedHuman" {
                let cp_url = before_parsed
                    .navigation
                    .as_ref()
                    .map(|(u, _, _)| u.as_str())
                    .unwrap_or(&goal.url);
                let cp_scroll = if before_parsed.frame.stack_depth > 1 {
                    before_parsed.frame.anchor_scroll_y
                } else {
                    before_parsed.frame.scroll_y
                };
                mint_resume_checkpoint(
                    db,
                    run_id,
                    &goal.profile_id,
                    profile_tier,
                    goal,
                    stop_reason,
                    cp_url,
                    cp_scroll,
                    before_parsed.frame.stack_depth,
                )?;
            }
            return Ok(chosen.op == BrowserOp::StopAchieved);
        }

        set_episode_status(
            db,
            run_id,
            "Actuating",
            "",
            step_idx,
            refusal_count,
            consecutive_waits,
            obs_complete,
        )?;

        // 4. Dispatch physical humanized operation with live frame_rev, L1.5 kinematics & origin pacing
        let matched_click_meta = (chosen.op == BrowserOp::MouseClickAt).then(|| {
            ctx.ledger
                .iter()
                .filter(|c| c.cond_kind == "click_target" && c.status != "satisfied")
                .find(|c| browser_features::click_matches(&chosen.expected_label, &c.expected_value, before_parsed.frame.has_blocking_modal))
                .and_then(|c| goal.cond_meta.get(&c.cond_id))
        }).flatten();
        let armed_edge_firing = chosen.gate_reason == "open_armed_edge_watch"
            || matched_click_meta.is_some_and(|m| m.wait_for_enabled);
        let sustained_witness_req = matched_click_meta.is_some_and(|m| m.sustained_witness);
        let bound_attachment = matched_click_meta
            .and_then(|m| m.attachment_id.as_ref())
            .and_then(|aid| goal.authorized_attachments.get(aid));
        let is_deep_read_layer = goal.goal_kind == "page_read"
            || (goal.goal_kind == "feed_cruise"
                && (before_parsed.frame.stack_depth > 1
                    || before_parsed.frame.has_blocking_modal
                    || active_drill.as_ref().is_some_and(|d| d.in_same_tab_detail)));
        let active_pacing = match goal.pacing_override.or(if trigger || armed_edge_firing { None } else { teacher_pacing_override }) {
            Some(p) => p,
            None => browser_tables::decide_pacing_profile(
                trigger || armed_edge_firing,
                is_deep_read_layer,
                ctx.ledger.iter().any(|c| c.cond_kind == "fill_slot" && c.status != "satisfied"),
            )?,
        };
        let step_origin = extract_url_origin(&goal.url);
        let pacing_gate = evaluate_origin_pacing_ledger(db, &goal.profile_id, &step_origin, active_pacing)?;
        let act_req = format!(
            "{{\"cmd\":\"ACTUATE\",\"op\":{},\"docEpoch\":{},\"frameRev\":{},\"targetElemKey\":{},\"hitX\":{:.2},\"hitY\":{:.2},\"expectedTag\":{},\"expectedRole\":{},\"expectedLabel\":{},\"textPayload\":{},\"inputMode\":{},\"comboPayload\":{},\"scrollDx\":{:.2},\"scrollDy\":{:.2},\"navKind\":{},\"revealTrigger\":{},\"sustainedWitness\":{},\"attachmentPath\":{},\"attachmentSizeBytes\":{},\"pacingProfile\":{},\"dwellMultiplier\":{:.2},\"kinematicsMode\":{}}}",
            escape_json_str(chosen.op.as_str()),
            before_parsed.frame.doc_epoch,
            before_parsed.frame.frame_rev,
            escape_json_str(&chosen.target_elem_key),
            chosen.hit_x,
            chosen.hit_y,
            escape_json_str(&chosen.expected_tag),
            escape_json_str(&chosen.expected_role),
            escape_json_str(&chosen.expected_label),
            escape_json_str(&chosen.text_payload),
            escape_json_str(&chosen.input_mode),
            escape_json_str(&chosen.combo_payload),
            chosen.scroll_dx,
            chosen.scroll_dy,
            escape_json_str(&chosen.nav_kind),
            chosen.gate_reason == "reveal_trigger",
            sustained_witness_req,
            escape_json_str(bound_attachment.map_or("", |a| a.path.as_str())),
            bound_attachment.map_or(0, |a| a.size_bytes),
            escape_json_str(active_pacing.as_str()),
            pacing_gate.dwell_multiplier(),
            escape_json_str(&goal.kinematics_mode),
        );

        let act_resp = match driver.request(&act_req) {
            Ok(v) if v.field_bool("ok") == Some(true) => v,
            Ok(v) => return incomplete("ACT",driver_error_code(v.field_str("errorCode").unwrap_or("OBSERVATION_INCOMPLETE")),step_idx + 1,refusal_count + 1),
            Err(_) => return incomplete("ACT","DRIVER_IO_ERROR",step_idx + 1,refusal_count + 1),
        };
        let Some(act_status) = act_resp.field_str("actuationStatus").filter(|s| !s.is_empty()) else {
            return incomplete("ACT","MISSING_ACTUATION_STATUS", step_idx + 1, refusal_count + 1);
        };
        let Some(mut after_parsed) = act_resp.field("frame").and_then(|v| parse_driver_frame(v).ok()) else {
            return incomplete("AFTER_FRAME_PARSE","INVALID_FRAME", step_idx + 1, refusal_count + 1);
        };
        after_parsed.frame.scoped_auth_allowed = scoped_auth_allowed;
        let refusal_code = act_resp.field_str("refusalCode").unwrap_or("").to_string();
        attempted |= chosen.op == BrowserOp::MouseClickAt;
        expired = refusal_code == "EDGE_EXPIRED";
        timed_out = refusal_code == "TRIGGER_TIMEOUT"
            || (trigger && act_resp.field_bool("triggerTimedOut") == Some(true));
        let dom_added_count = act_resp.field_i64("domAddedCount").unwrap_or(0);
        let latency_ms = act_resp.field_i64("latencyMs").unwrap_or(0);

        let mut extracted_delta = 0i64;
        let mut newly_extracted_keys: Vec<String> = Vec::new();
        if let Some(items_arr) = act_resp.field("extractedItems").and_then(|v| v.as_arr())
            .filter(|_| chosen.op == BrowserOp::ExtractViewportBatch && act_status == "executed"
                && !after_parsed.frame.has_captcha_barrier) {
            let mut witnessed = Vec::new();
            for item_v in items_arr {
                let ikey = item_v.field_str("itemKey").unwrap_or("").trim();
                let fjson = item_v.field_str("fieldsJson").unwrap_or("");
                if ikey.is_empty() || fjson.is_empty() || !after_parsed.elements.iter().any(|el|
                    el.exposure_state == "exposed" && el.surface_kind == "item"
                        && el.item_key == ikey && el.item_fields_json == fjson) {
                    return incomplete("EXTRACTION","UNWITNESSED_ITEM", step_idx + 1, refusal_count + 1);
                }
                witnessed.push((ikey, fjson));
            }
            let mut collected = ctx.collected_item_keys;
            for (ikey, fjson) in witnessed {
                if !collected.insert(ikey.to_string()) {
                    continue;
                }
                db.execute_one(
                    "INSERT INTO extracted_items (run_id, step_idx, item_key, fields_json)
                     VALUES (?1, ?2, ?3, ?4)",
                    &[
                        SqlParam::Text(run_id.to_string()),
                        SqlParam::Int(step_idx),
                        SqlParam::Text(ikey.to_string()),
                        SqlParam::Text(fjson.to_string()),
                    ],
                )?;
                newly_extracted_keys.push(ikey.to_string());
                extracted_delta += 1;
            }
        }

        let after_frame_id = persist_frame_and_elements(db, run_id, step_idx + 1, &after_parsed)?;

        // 5. Compute objective delta receipt
        let focus_acquired = !before_parsed.frame.active_editable
            && after_parsed.frame.active_editable
            || (!chosen.target_elem_key.is_empty()
                && after_parsed.frame.active_elem_key == chosen.target_elem_key
                && before_parsed.frame.active_elem_key != chosen.target_elem_key);

        let echo_matched = if chosen.op == BrowserOp::KeyTypeText && !chosen.text_payload.is_empty()
        {
            after_parsed
                .elements
                .iter()
                .any(|el| el.current_value == chosen.text_payload)
        } else {
            false
        };

        let popup_delta = (after_parsed.frame.has_blocking_modal as i64)
            - (before_parsed.frame.has_blocking_modal as i64);
        let win_dy = after_parsed.frame.scroll_y - before_parsed.frame.scroll_y;
        let win_dx = after_parsed.frame.scroll_x - before_parsed.frame.scroll_x;
        let container_scroll = act_resp.field_f64("containerScrollDelta").unwrap_or(0.0);
        let scroll_delta = if win_dy.abs() >= win_dx.abs() && win_dy.abs() >= container_scroll.abs() {
            win_dy
        } else if win_dx.abs() >= container_scroll.abs() {
            win_dx
        } else {
            container_scroll
        };
        let doc_epoch_changed = after_parsed.frame.doc_epoch != before_parsed.frame.doc_epoch;
        let frame_rev_changed = after_parsed.frame.frame_rev != before_parsed.frame.frame_rev;

        let uploaded_bytes = act_resp.field_i64("uploadedBytes").unwrap_or(0);
        let artifact_bytes = act_resp.field_i64("artifactBytes").unwrap_or(0);
        let physical_effect = focus_acquired
            || echo_matched
            || popup_delta != 0
            || scroll_delta.abs() > 2.0
            || dom_added_count > 0
            || extracted_delta > 0
            || uploaded_bytes > 0
            || artifact_bytes > 0
            || doc_epoch_changed
            || (chosen.op == BrowserOp::WaitVisualSettle
                && (!after_parsed.frame.visual_loading
                    || after_parsed.frame.inflight_mutations == 0
                    || after_parsed.stream_progress > before_parsed.stream_progress))
            || (chosen.op == BrowserOp::MouseClickAt && frame_rev_changed);

        let optimistic_initial_flip = act_resp
            .field_bool("optimisticInitialFlip")
            .unwrap_or(physical_effect);
        let optimistic_rolled_back = sustained_witness_req && {
            let post_active = match matched_click_meta.and_then(|m| m.confirmed_text.as_deref()) {
                Some(ctxt) => {
                    let needle = ctxt.to_ascii_lowercase();
                    after_parsed.visible_texts.iter().any(|t| t.to_ascii_lowercase().contains(&needle))
                }
                None => optimistic_initial_flip && !after_parsed.has_error_alert,
            };
            !matches!(
                browser_tables::decide_optimistic_witness(
                    optimistic_initial_flip,
                    post_active,
                    after_parsed.has_error_alert,
                ),
                Ok(browser_tables::OptimisticWitnessDecision::SustainedConfirmed)
            )
        };
        let upload_or_artifact_missing = (bound_attachment.is_some() && uploaded_bytes <= 0)
            || (matched_click_meta.is_some_and(|m| m.require_artifact_bytes) && artifact_bytes <= 0);

        let reveal = (chosen.gate_reason == "reveal_trigger").then(|| {
            let missing = browser_features::missing_required_slots(&ctx.ledger, &before_parsed.elements);
            let still_missing = browser_features::missing_required_slots(&ctx.ledger, &after_parsed.elements);
            let opened = missing.difference(&still_missing).next().is_some();
            browser_tables::reveal_progress(act_status == "executed" && opened, doc_epoch_changed)
        }).transpose()?;
        let no_effect = optimistic_rolled_back
            || upload_or_artifact_missing
            || reveal.map_or(act_status != "executed" || !physical_effect, |r| r.no_effect);
        let risk_triggered = act_status == "refused_risk"
            || after_parsed.frame.has_captcha_barrier
            || refusal_code == "RISK_CONTROL_DETECTED";
        record_origin_pacing_step(
            db,
            &goal.profile_id,
            &step_origin,
            chosen.op == BrowserOp::BrowserNavOp || doc_epoch_changed,
            act_status == "executed" || risk_triggered,
            risk_triggered,
        )?;

        let receipt_id=db.execute_one(
            "INSERT INTO receipts (
                run_id, step_idx, before_frame_id, after_frame_id, chosen_op, target_elem_key,
                actuation_status, refusal_code, focus_acquired, echo_matched, popup_delta,
                scroll_delta, dom_added_count, extracted_delta, no_effect, latency_ms
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)",
            &[
                SqlParam::Text(run_id.to_string()),
                SqlParam::Int(step_idx),
                SqlParam::Int(before_frame_id),
                SqlParam::Int(after_frame_id),
                SqlParam::Text(chosen.op.as_str().to_string()),
                SqlParam::Text(chosen.target_elem_key.clone()),
                SqlParam::Text(act_status.to_string()),
                SqlParam::Text(refusal_code.clone()),
                SqlParam::Int(if focus_acquired { 1 } else { 0 }),
                SqlParam::Int(if echo_matched { 1 } else { 0 }),
                SqlParam::Int(popup_delta),
                SqlParam::Float(scroll_delta),
                SqlParam::Int(dom_added_count),
                SqlParam::Int(extracted_delta),
                SqlParam::Int(if no_effect { 1 } else { 0 }),
                SqlParam::Int(latency_ms),
            ],
        )?;

        if act_status == "refused_stale" {
            refusal_count += 1;
        } else if no_effect && chosen.op != BrowserOp::WaitVisualSettle {
            refusal_count += 1;
        }

        if chosen.op == BrowserOp::WaitVisualSettle {
            if chosen.gate_reason == "open_monotonic_stream_wait" {
                let progressed_stream = after_parsed.stream_progress > before_parsed.stream_progress
                    || (before_parsed.stream_active && !after_parsed.stream_active);
                if progressed_stream {
                    consecutive_waits = 0;
                    stream_stall_windows = 0;
                } else {
                    stream_stall_windows += 1;
                    consecutive_waits += 1;
                }
            } else if chosen.gate_reason == "open_armed_edge_watch" {
                armed_wait_steps += 1;
                consecutive_waits = 0;
            } else {
                consecutive_waits += 1;
            }
        } else {
            consecutive_waits = 0;
            stream_stall_windows = 0;
        }

        if goal.cruise_spec.is_some() && act_status == "executed" {
            if chosen.op == BrowserOp::MouseClickAt && chosen.gate_reason == "open_feed_card_drill" {
                if let Some(card_key) = before_parsed
                    .elements
                    .iter()
                    .find(|e| e.elem_key == chosen.target_elem_key)
                    .and_then(|e| e.target_slot_name.strip_prefix("drill:"))
                    .map(str::to_string)
                {
                    if after_parsed.frame.has_blocking_modal {
                        active_drill = Some(ActiveCruiseDrill {
                            card_key,
                            layer_kind: "modal_drawer".to_string(),
                            entry_scroll_y: before_parsed.frame.scroll_y,
                            in_same_tab_detail: false,
                            detail_doc_epoch: after_parsed.frame.doc_epoch,
                            slide_count: 0,
                            comment_count: 0,
                            detail_scroll_count: 0,
                            detail_keys: Vec::new(),
                            last_carousel_click_slides: None,
                        });
                    } else if after_parsed.frame.stack_depth > 1 {
                        active_drill = Some(ActiveCruiseDrill {
                            card_key,
                            layer_kind: after_parsed.frame.surface_layer_kind.clone(),
                            entry_scroll_y: after_parsed.frame.anchor_scroll_y,
                            in_same_tab_detail: false,
                            detail_doc_epoch: after_parsed.frame.doc_epoch,
                            slide_count: 0,
                            comment_count: 0,
                            detail_scroll_count: 0,
                            detail_keys: Vec::new(),
                            last_carousel_click_slides: None,
                        });
                    } else if after_parsed.frame.doc_epoch != before_parsed.frame.doc_epoch {
                        active_drill = Some(ActiveCruiseDrill {
                            card_key,
                            layer_kind: "same_tab_detail".to_string(),
                            entry_scroll_y: before_parsed.frame.scroll_y,
                            in_same_tab_detail: true,
                            detail_doc_epoch: after_parsed.frame.doc_epoch,
                            slide_count: 0,
                            comment_count: 0,
                            detail_scroll_count: 0,
                            detail_keys: Vec::new(),
                            last_carousel_click_slides: None,
                        });
                    } else {
                        drilled_card_keys.insert(card_key);
                    }
                }
            } else if chosen.op == BrowserOp::MouseClickAt
                && chosen.gate_reason == "open_detail_carousel_next"
            {
                if let Some(ref mut ad) = active_drill {
                    ad.last_carousel_click_slides = Some(ad.slide_count);
                }
            } else if chosen.op == BrowserOp::WheelScroll {
                if let Some(ref mut ad) = active_drill {
                    ad.detail_scroll_count = ad.detail_scroll_count.saturating_add(1);
                }
            }

            if let Some(ref mut ad) = active_drill {
                for ik in &newly_extracted_keys {
                    if ik.starts_with("slide:") {
                        ad.slide_count += 1;
                        ad.detail_keys.push(ik.clone());
                    } else if ik.starts_with("comment:") {
                        ad.comment_count += 1;
                        ad.detail_keys.push(ik.clone());
                    } else if ik.starts_with("detail:") {
                        ad.detail_keys.push(ik.clone());
                    }
                }
            }

            let returned_to_root = active_drill.as_ref().is_some_and(|ad| {
                !after_parsed.frame.has_blocking_modal
                    && after_parsed.frame.stack_depth == 1
                    && (!ad.in_same_tab_detail || after_parsed.frame.doc_epoch != ad.detail_doc_epoch)
            });
            if let Some(ad) = returned_to_root.then(|| active_drill.take()).flatten() {
                let newly_drilled = drilled_card_keys.insert(ad.card_key.clone());
                let exit_scroll_y = after_parsed.frame.scroll_y;
                let anchor_delta = (exit_scroll_y - ad.entry_scroll_y).abs();
                let has_detail_evidence = !ad.detail_keys.is_empty();
                let anchor_restored = anchor_delta <= 4.0 && has_detail_evidence;
                if has_detail_evidence {
                    drill_seq += 1;
                    let detail_keys_json =
                        serde_json::to_string(&ad.detail_keys).unwrap_or_else(|_| "[]".to_string());
                    db.execute_one(
                        "INSERT INTO feed_cruise_drills (
                            run_id, drill_seq, card_key, layer_kind, entry_anchor_scroll_y,
                            exit_scroll_y, anchor_restored, slide_count, comment_count, detail_keys_json, created_at_ms
                        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
                        &[
                            SqlParam::Text(run_id.to_string()),
                            SqlParam::Int(drill_seq),
                            SqlParam::Text(ad.card_key.clone()),
                            SqlParam::Text(ad.layer_kind.clone()),
                            SqlParam::Float(ad.entry_scroll_y),
                            SqlParam::Float(exit_scroll_y),
                            SqlParam::Int(if anchor_restored { 1 } else { 0 }),
                            SqlParam::Int(ad.slide_count as i64),
                            SqlParam::Int(ad.comment_count as i64),
                            SqlParam::Text(detail_keys_json),
                            SqlParam::Int(now_ms()),
                        ],
                    )?;
                    if anchor_restored && newly_drilled {
                        let ev = format!("drilled_and_restored:{}:dy={:.1}", ad.card_key, anchor_delta);
                        db.execute(
                            "UPDATE goal_ledger
                             SET current_count = MIN(target_count, current_count + 1),
                                 status = CASE WHEN current_count + 1 >= target_count THEN 'satisfied' ELSE 'pending' END,
                                 evidence = ?1
                             WHERE run_id = ?2 AND cond_kind = 'drill_cards'",
                            &[SqlParam::Text(ev), SqlParam::Text(run_id.to_string())],
                        )?;
                    }
                }
            }
        }

        // A reveal or focus click is a prerequisite, not evidence of submission.
        let clicked_witness = if chosen.op == BrowserOp::MouseClickAt
            && act_status == "executed"
            && (!no_effect || sustained_witness_req)
            && !browser_tables::FILL_PREREQUISITE_CLICKS.contains(&chosen.gate_reason.as_str())
        {
            Some(ClickWitness {
                elem_key: chosen.target_elem_key.as_str(),
                label: chosen.expected_label.as_str(),
                in_modal: before_parsed.frame.has_blocking_modal,
                optimistic_initial_flip,
                uploaded_bytes,
                artifact_bytes,
            })
        } else {
            None
        };
        let post=refresh_goal_ledger_from_observation(db, run_id, &after_parsed, goal, clicked_witness)?;
        let progress=post.iter().any(|c|c.required && ctx.ledger.iter().any(|old|
            old.cond_id==c.cond_id && old.status!="satisfied" && c.current_count>old.current_count)
            && browser_tables::PROGRESS_LINKS.contains(&(chosen.op,c.cond_kind.as_str())));
        db.execute_one("INSERT INTO decision_progress(decision_id,receipt_id,progressed,sub_progress_reason) VALUES(?1,?2,?3,?4)",
            &[SqlParam::Int(decision_id),SqlParam::Int(receipt_id),SqlParam::Int(progress as i64),
              reveal.and_then(|r| r.label_reason).map_or(SqlParam::Null, |label| SqlParam::Text(label.into()))])?;

        step_idx += 1;
        set_episode_status(
            db,
            run_id,
            "Evaluating",
            "",
            step_idx,
            refusal_count,
            consecutive_waits,
            !after_parsed.frame.unassessed_blocking_gap,
        )?;

        cached_after_frame = Some((after_frame_id, after_parsed));

        if step_idx > goal.max_steps + 1 {
            set_episode_status(
                db,
                run_id,
                "Unachievable",
                "BUDGET_EXHAUSTED",
                step_idx,
                refusal_count,
                consecutive_waits,
                true,
            )?;
            return Ok(false);
        }
    }
}

fn cmd_trace(args: &[String]) -> i32 {
    let mut include_items = false;
    let mut run_id: Option<String> = None;
    let mut db_flag: Option<String> = None;
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--items" => {
                include_items = true;
                i += 1;
            }
            "--run-id" if i + 1 < args.len() => {
                run_id = Some(args[i + 1].clone());
                i += 2;
            }
            "--db-path" if i + 1 < args.len() => {
                db_flag = Some(args[i + 1].clone());
                i += 2;
            }
            _ => i += 1,
        }
    }
    let Some(rid) = run_id else {
        eprintln!("{{\"ok\":false,\"errorCode\":\"MISSING_RUN_ID\",\"message\":\"--run-id <id> is required\"}}");
        return EXIT_USAGE_OR_ERROR;
    };
    let paths = resolve_paths(db_flag.as_deref(), None, None);
    let db = match BrowserDb::open(&paths.db_path) {
        Ok(d) => d,
        Err(e) => {
            eprintln!(
                "{{\"ok\":false,\"errorCode\":\"DB_OPEN_ERROR\",\"message\":{}}}",
                escape_json_str(&e)
            );
            return EXIT_USAGE_OR_ERROR;
        }
    };
    match build_trace_json(&db, &rid, include_items)
        .and_then(|s| serde_json::from_str::<Value>(&s).map_err(|e| e.to_string()))
    {
        Ok(mut body) => {
            body["telemetry"] = browser_telemetry::receipt(
                &paths,
                body["callerApp"].as_str().expect("trace caller"),
                body["modelSource"].as_str().expect("trace model source"),
                Ok(()),
            );
            println!("{body}");
            EXIT_OK
        }
        Err(e) => {
            println!(
                "{{\"ok\":false,\"errorCode\":\"RUN_NOT_FOUND\",\"message\":{}}}",
                escape_json_str(&e)
            );
            EXIT_USAGE_OR_ERROR
        }
    }
}

fn rank_allowed(model: &nnbin::Model, candidates: &[ActionCandidate]) -> Result<usize, &'static str> {
    let slots = candidates.iter().map(|c| c.gate_allowed.then_some(&c.features));
    nn_native::policy::rank64(model, slots, |_, _| {})
}

fn cmd_verify_features(args: &[String]) -> i32 {
    let mut db_flag: Option<String> = None;
    let mut model_flag: Option<String> = None;
    let mut no_seed = false;
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--db-path" if i + 1 < args.len() => {
                db_flag = Some(args[i + 1].clone());
                i += 2;
            }
            "--model-path" | "--model" if i + 1 < args.len() => {
                model_flag = Some(args[i + 1].clone());
                i += 2;
            }
            "--no-seed" => {
                no_seed = true;
                i += 1;
            }
            _ => i += 1,
        }
    }
    let paths = resolve_paths(db_flag.as_deref(), model_flag.as_deref(), None);
    let db = match BrowserDb::open(&paths.db_path) {
        Ok(d) => d,
        Err(e) => {
            eprintln!("{}", e);
            return EXIT_USAGE_OR_ERROR;
        }
    };
    if !no_seed {
        if let Err(error) = Release::resolve(&paths).model {
            eprintln!("{}", error);
            return EXIT_USAGE_OR_ERROR;
        }
    }

    // Verify 0 forbidden identity tokens in slot names
    for &slot_name in &BROWSER_FEATURE_SLOT_NAMES {
        if slot_name.contains("url")
            || slot_name.contains("selector")
            || slot_name.contains("source_family")
            || slot_name.contains("xpath")
        {
            println!(
                "{{\"ok\":false,\"errorCode\":\"FORBIDDEN_SLOT_NAME\",\"slot\":{}}}",
                escape_json_str(slot_name)
            );
            return EXIT_VERIFICATION_FAILED;
        }
    }

    let groups = match load_labeled_groups(&db) {
        Ok(g) => g,
        Err(e) => {
            eprintln!("{}", e);
            return EXIT_USAGE_OR_ERROR;
        }
    };
    let collisions = detect_feature_collisions(&groups);
    if !collisions.is_empty() {
        let ts = now_ms();
        let cycle_id = format!("verify-{}", ts);
        for c in &collisions {
            let _ = db.execute(
                "INSERT INTO conflict_records (
                    cycle_id, feature_hash, decision_id_a, decision_id_b, op_a, op_b, detail, created_at_ms
                ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                &[
                    SqlParam::Text(cycle_id.clone()),
                    SqlParam::Text(c.feature_hash.clone()),
                    SqlParam::Int(c.decision_id_a),
                    SqlParam::Int(c.decision_id_b),
                    SqlParam::Text(c.op_a.clone()),
                    SqlParam::Text(c.op_b.clone()),
                    SqlParam::Text(c.detail.clone()),
                    SqlParam::Int(ts),
                ],
            );
        }
        println!(
            "{{\"ok\":false,\"encoderVersion\":{},\"featureDim\":64,\"labeledGroups\":{},\"collisionCount\":{},\"firstConflict\":{}}}",
            escape_json_str(NN_BROWSER_POLICY_ENCODER_VERSION),
            groups.len(),
            collisions.len(),
            escape_json_str(&collisions[0].detail)
        );
        return EXIT_VERIFICATION_FAILED;
    }

    println!(
        "{{\"ok\":true,\"encoderVersion\":{},\"featureDim\":64,\"slotCount\":{},\"labeledGroups\":{},\"collisionCount\":0}}",
        escape_json_str(NN_BROWSER_POLICY_ENCODER_VERSION),
        BROWSER_FEATURE_SLOT_NAMES.len(),
        groups.len()
    );
    EXIT_OK
}

fn cmd_table(args: &[String]) -> i32 {
    let form=args.first().map(String::as_str).unwrap_or("");
    let (fields,rows) = match form {
        "relations" => (r#"{"kind":"enum","anchor":"string"}"#,
            ELEMENT_RELATIONS.iter().map(|r|r.message(None)).collect::<Vec<_>>()),
        "properties" => (r#"{"element":"string","property":"enum","equals":"boolean"}"#,
            ELEMENT_PROPERTIES.iter().map(|r|r.message(None)).collect::<Vec<_>>()),
        _ => return cmd_table_status(args),
    };
    if args.len()!=1 { eprintln!("expected table {}",form); return EXIT_USAGE_OR_ERROR; }
    println!(r#"{{"schema":"nn-browser.element-{}.v1","fields":{},"rows":[{}]}}"#,form,fields,rows.join(","));
    EXIT_OK
}

fn cmd_table_status(args: &[String]) -> i32 {
    let mut db_flag: Option<String> = None;
    let mut model_flag: Option<String> = None;
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--db-path" if i + 1 < args.len() => {
                db_flag = Some(args[i + 1].clone());
                i += 2;
            }
            "--model-path" | "--model" if i + 1 < args.len() => {
                model_flag = Some(args[i + 1].clone());
                i += 2;
            }
            _ => i += 1,
        }
    }
    let paths = resolve_paths(db_flag.as_deref(), model_flag.as_deref(), None);
    let db = match BrowserDb::open(&paths.db_path) {
        Ok(d) => d,
        Err(e) => {
            eprintln!("{}", e);
            return EXIT_USAGE_OR_ERROR;
        }
    };
    let release=Release::resolve(&paths);
    let model_digest=match &release.model {
        Ok(model)=>&model.digest,
        Err(e)=>{let mut body=json!({"ok":false,"errorCode":"POLICY_MODEL_INVALID","message":e});release.stamp(&mut body);eprintln!("{body}");return EXIT_USAGE_OR_ERROR;}
    };

    let episodes = db.query_i64("SELECT COUNT(*) FROM episodes", &[]).unwrap_or(0);
    let frames = db.query_i64("SELECT COUNT(*) FROM viewport_frames", &[]).unwrap_or(0);
    let elements = db.query_i64("SELECT COUNT(*) FROM viewport_elements", &[]).unwrap_or(0);
    let ledger = db.query_i64("SELECT COUNT(*) FROM goal_ledger", &[]).unwrap_or(0);
    let receipts = db.query_i64("SELECT COUNT(*) FROM receipts", &[]).unwrap_or(0);
    let decisions = db.query_i64("SELECT COUNT(*) FROM decision_steps", &[]).unwrap_or(0);
    let items = db.query_i64("SELECT COUNT(*) FROM extracted_items", &[]).unwrap_or(0);
    let cycles = db.query_i64("SELECT COUNT(*) FROM flywheel_cycles", &[]).unwrap_or(0);
    let conflicts = db.query_i64("SELECT COUNT(*) FROM conflict_records", &[]).unwrap_or(0);

    let raw=format!(
        "{{\"ok\":true,\"homeDir\":{},\"dbPath\":{},\"modelPath\":{},\"activeModelDigest\":{},\"declaredObjects\":{},\"declaredConfigKeys\":{},\"operators\":12,\"tables\":{{\"episodes\":{},\"viewport_frames\":{},\"viewport_elements\":{},\"goal_ledger\":{},\"receipts\":{},\"decision_steps\":{},\"extracted_items\":{},\"flywheel_cycles\":{},\"conflict_records\":{}}}}}",
        escape_json_str(&paths.home_dir.to_string_lossy()),
        escape_json_str(&paths.db_path.to_string_lossy()),
        escape_json_str(&paths.model_path.to_string_lossy()),
        escape_json_str(&model_digest),
        BROWSER_OBJECTS.len(),
        BROWSER_CONFIG.len(),
        episodes,
        frames,
        elements,
        ledger,
        receipts,
        decisions,
        items,
        cycles,
        conflicts,
    );
    let mut body: Value=serde_json::from_str(&raw).expect("table status JSON");
    release.stamp(&mut body);
    println!("{body}");
    EXIT_OK
}

fn cmd_flywheel(args: &[String]) -> i32 {
    let sub = args.first().map(|s| s.as_str()).unwrap_or("status");
    let mut db_flag: Option<String> = None;
    let mut model_flag: Option<String> = None;
    let mut training_target = false;
    let mut pkg_flag: Option<String> = None;
    let mut promote_local = false;
    let mut no_seed = false;
    let mut dry_run = false;
    let mut max_incomplete_flag: Option<usize> = None;
    let mut max_failed_flag: Option<usize> = None;
    let mut vacuum = false;

    let mut i = 1;
    while i < args.len() {
        match args[i].as_str() {
            "--db-path" if i + 1 < args.len() => {
                db_flag = Some(args[i + 1].clone());
                i += 2;
            }
            "--model-path" | "--model" if i + 1 < args.len() => {
                training_target = args[i] == "--model-path";
                model_flag = Some(args[i + 1].clone());
                i += 2;
            }
            "--package-json" if i + 1 < args.len() => {
                pkg_flag = Some(args[i + 1].clone());
                i += 2;
            }
            "--max-incomplete" if i + 1 < args.len() => {
                let Ok(v) = args[i + 1].parse::<usize>() else {
                    println!(r#"{{"ok":false,"errorCode":"ARGUMENTS_INVALID"}}"#);
                    return EXIT_USAGE_OR_ERROR;
                };
                max_incomplete_flag = Some(v);
                i += 2;
            }
            "--max-failed-episodes" if i + 1 < args.len() => {
                let Ok(v) = args[i + 1].parse::<usize>() else {
                    println!(r#"{{"ok":false,"errorCode":"ARGUMENTS_INVALID"}}"#);
                    return EXIT_USAGE_OR_ERROR;
                };
                max_failed_flag = Some(v);
                i += 2;
            }
            "--vacuum" => {
                vacuum = true;
                i += 1;
            }
            "--promote-local" => {
                promote_local = true;
                i += 1;
            }
            "--no-seed" => {
                no_seed = true;
                i += 1;
            }
            "--dry-run" => {
                dry_run = true;
                i += 1;
            }
            other => {
                println!(
                    "{{\"ok\":false,\"errorCode\":\"ARGUMENTS_INVALID\",\"flag\":{}}}",
                    escape_json_str(other)
                );
                return EXIT_USAGE_OR_ERROR;
            }
        }
    }

    let mut paths = resolve_paths(db_flag.as_deref(), model_flag.as_deref(), None);
    paths.training_target = training_target && matches!(sub, "tick" | "train") && !no_seed;
    let db = match BrowserDb::open(&paths.db_path) {
        Ok(d) => d,
        Err(e) => {
            eprintln!("{}", e);
            return EXIT_USAGE_OR_ERROR;
        }
    };

    match sub {
        "bootstrap" => {
            let pkg_path = pkg_flag.map(PathBuf::from);
            match bootstrap_browser_model(&db, &paths.model_path, pkg_path.as_deref()) {
                Ok(m) => {
                    println!(
                        "{{\"ok\":true,\"modelId\":{},\"version\":{},\"encoderVersion\":{},\"digest\":{},\"modelPath\":{}}}",
                        escape_json_str(&m.model_id),
                        escape_json_str(&m.version),
                        escape_json_str(&m.encoder_version),
                        escape_json_str(&m.digest),
                        escape_json_str(&paths.model_path.to_string_lossy())
                    );
                    EXIT_OK
                }
                Err(e) => {
                    eprintln!(
                        "{{\"ok\":false,\"errorCode\":\"BOOTSTRAP_FAILED\",\"message\":{}}}",
                        escape_json_str(&e)
                    );
                    EXIT_VERIFICATION_FAILED
                }
            }
        }
        "label" => match label_unlabeled_decisions(&db) {
            Ok((labeled, incomplete)) => {
                if let Err(e) = browser_flywheel::compact_flywheel_incomplete_growth(
                    &db,
                    Some(&paths.db_path),
                    max_incomplete_flag,
                    max_failed_flag,
                    None,
                    vacuum,
                ) {
                    eprintln!("{}", e);
                    return EXIT_USAGE_OR_ERROR;
                }
                println!(
                    "{{\"ok\":true,\"labeled\":{},\"incomplete\":{}}}",
                    labeled, incomplete
                );
                EXIT_OK
            }
            Err(e) => {
                eprintln!("{}", e);
                EXIT_USAGE_OR_ERROR
            }
        },
        "rebucket" => match rebucket_episodes_by_layout_family(&db, dry_run) {
            Ok(summary) => {
                println!("{}", summary.to_json());
                EXIT_OK
            }
            Err(e) => {
                println!(
                    "{{\"ok\":false,\"errorCode\":\"FLYWHEEL_REBUCKET_FAILED\",\"message\":{}}}",
                    escape_json_str(&e)
                );
                EXIT_USAGE_OR_ERROR
            }
        },
        "compact" => {
            if let Err(e) = label_unlabeled_decisions(&db) {
                println!(
                    "{{\"ok\":false,\"errorCode\":\"FLYWHEEL_LABEL_FAILED\",\"message\":{}}}",
                    escape_json_str(&e)
                );
                return EXIT_USAGE_OR_ERROR;
            }
            match browser_flywheel::compact_flywheel_incomplete_growth(
                &db,
                Some(&paths.db_path),
                max_incomplete_flag,
                max_failed_flag,
                None,
                vacuum,
            ) {
                Ok(summary) => {
                    println!("{}", summary.to_json());
                    EXIT_OK
                }
                Err(e) => {
                    println!(
                        "{{\"ok\":false,\"errorCode\":\"FLYWHEEL_COMPACT_FAILED\",\"message\":{}}}",
                        escape_json_str(&e)
                    );
                    EXIT_USAGE_OR_ERROR
                }
            }
        },
        "tick" | "train" => {
            let effective_promote = promote_local || sub == "train";
            match run_flywheel_tick(&db, &paths, effective_promote, !no_seed) {
                Ok(rep) => {
                    let count=match db.query_i64("SELECT COUNT(*) FROM cycle_members WHERE cycle_id=?1 AND is_anchor=0 AND split_bucket='verification' AND legal_count>1",&[SqlParam::Text(rep.cycle_id.clone())]){
                        Ok(n)=>n,Err(e)=>{eprintln!("{}",e);return EXIT_USAGE_OR_ERROR}
                    };
                    println!(
                        "{{\"ok\":true,\"competitiveVerificationGroups\":{count},\"cycleId\":{},\"outcome\":{},\"reason\":{},\"priorDigest\":{},\"candidateDigest\":{},\"trainGroups\":{},\"devGroups\":{},\"verificationGroups\":{},\"collisionCount\":{},\"priorAnchorAcc\":{:.4},\"candAnchorAcc\":{:.4},\"priorVerifAcc\":{:.4},\"candVerifAcc\":{:.4},\"reloadParityOk\":{},\"casOk\":{}}}",
                        escape_json_str(&rep.cycle_id),
                        escape_json_str(&rep.outcome),
                        escape_json_str(&rep.reason),
                        escape_json_str(&rep.prior_digest),
                        escape_json_str(&rep.candidate_digest),
                        rep.train_groups,
                        rep.dev_groups,
                        rep.verification_groups,
                        rep.collision_count,
                        rep.prior_anchor_acc,
                        rep.cand_anchor_acc,
                        rep.prior_verif_acc,
                        rep.cand_verif_acc,
                        if rep.reload_parity_ok { "true" } else { "false" },
                        if rep.cas_ok { "true" } else { "false" },
                    );
                    EXIT_OK
                }
                Err(e) => {
                    eprintln!(
                        "{{\"ok\":false,\"errorCode\":\"FLYWHEEL_TICK_ERROR\",\"message\":{}}}",
                        escape_json_str(&e)
                    );
                    EXIT_USAGE_OR_ERROR
                }
            }
        }
        "history" => {
            let rows = db
                .query(
                    "SELECT cycle_id, outcome, reason, prior_model_digest, candidate_model_digest,
                            train_groups, verification_groups, collision_count, prior_verif_acc, cand_verif_acc,
                            (SELECT sum(is_anchor=0 AND split_bucket='verification' AND legal_count>1)
                             FROM cycle_members m WHERE m.cycle_id=flywheel_cycles.cycle_id)
                     FROM flywheel_cycles ORDER BY started_at_ms DESC LIMIT 20",
                    &[],
                )
                .unwrap_or_default();
            let items: Vec<String> = rows
                .iter()
                .map(|r| {
                    format!(
                        "{{\"competitiveVerificationGroups\":{},\"cycleId\":{},\"outcome\":{},\"reason\":{},\"priorDigest\":{},\"candidateDigest\":{},\"trainGroups\":{},\"verificationGroups\":{},\"collisionCount\":{},\"priorVerifAcc\":{:.4},\"candVerifAcc\":{:.4}}}",
                        match r[10]{SqlParam::Int(n)=>n.to_string(),_=>"null".into()},
                        escape_json_str(r[0].as_str()),
                        escape_json_str(r[1].as_str()),
                        escape_json_str(r[2].as_str()),
                        escape_json_str(r[3].as_str()),
                        escape_json_str(r[4].as_str()),
                        r[5].as_i64(),
                        r[6].as_i64(),
                        r[7].as_i64(),
                        r[8].as_f64(),
                        r[9].as_f64(),
                    )
                })
                .collect();
            println!("{{\"ok\":true,\"cycles\":[{}]}}", items.join(","));
            EXIT_OK
        }
        "conflicts" => {
            let rows = db
                .query(
                    "SELECT conflict_id, cycle_id, feature_hash, decision_id_a, decision_id_b, op_a, op_b, detail
                     FROM conflict_records ORDER BY conflict_id DESC LIMIT 50",
                    &[],
                )
                .unwrap_or_default();
            let items: Vec<String> = rows
                .iter()
                .map(|r| {
                    format!(
                        "{{\"conflictId\":{},\"cycleId\":{},\"featureHash\":{},\"decisionA\":{},\"decisionB\":{},\"opA\":{},\"opB\":{},\"detail\":{}}}",
                        r[0].as_i64(),
                        escape_json_str(r[1].as_str()),
                        escape_json_str(r[2].as_str()),
                        r[3].as_i64(),
                        r[4].as_i64(),
                        escape_json_str(r[5].as_str()),
                        escape_json_str(r[6].as_str()),
                        escape_json_str(r[7].as_str()),
                    )
                })
                .collect();
            println!("{{\"ok\":true,\"conflicts\":[{}]}}", items.join(","));
            EXIT_OK
        }
        _ => {
            let labeled = db
                .query_i64(
                    "SELECT COUNT(*) FROM decision_steps WHERE label_status = 'labeled'",
                    &[],
                )
                .unwrap_or(0);
            let unlabeled = db
                .query_i64(
                    "SELECT COUNT(*) FROM decision_steps WHERE label_status = 'unlabeled'",
                    &[],
                )
                .unwrap_or(0);
            let incomplete = db
                .query_i64(
                    "SELECT COUNT(*) FROM decision_steps WHERE label_status = 'incomplete'",
                    &[],
                )
                .unwrap_or(0);
            let cycles = db
                .query_i64("SELECT COUNT(*) FROM flywheel_cycles", &[])
                .unwrap_or(0);
            let conflicts = db
                .query_i64("SELECT COUNT(*) FROM conflict_records", &[])
                .unwrap_or(0);
            let release=Release::resolve(&paths);
            let inc_cap = browser_flywheel::resolve_max_incomplete_steps(max_incomplete_flag);
            let mut body=json!({"labeledSteps":labeled,"unlabeledSteps":unlabeled,"incompleteSteps":incomplete,"incompleteCap":inc_cap,"cyclesRun":cycles,"conflictRecords":conflicts,"scheduleIntervalSec":7200,"scheduleMode":"launchd_single_shot_tick"});
            release.stamp(&mut body);
            if let Err(e)=release.model {
                body["ok"]=json!(false);body["errorCode"]=json!("POLICY_MODEL_INVALID");body["message"]=json!(e);
                eprintln!("{body}");return EXIT_USAGE_OR_ERROR;
            }
            body["ok"]=json!(true);body["activeModelDigest"]=json!(release.digest);println!("{body}");
            EXIT_OK
        }
    }
}

fn cmd_chips(args: &[String]) -> i32 {
    let sub = args.first().map(String::as_str).unwrap_or("status");
    let mut chips_flag: Option<String> = None;
    let mut foundry_flag: Option<String> = None;
    let mut rounds: usize = 100;
    let mut i = 1;
    while i < args.len() {
        match args[i].as_str() {
            "--chips-dir" if i + 1 < args.len() => {
                chips_flag = Some(args[i + 1].clone());
                i += 2;
            }
            "--foundry-dir" if i + 1 < args.len() => {
                foundry_flag = Some(args[i + 1].clone());
                i += 2;
            }
            "--rounds" if i + 1 < args.len() => {
                rounds = args[i + 1].parse::<usize>().unwrap_or(100).clamp(1, 10_000);
                i += 2;
            }
            other => {
                println!(
                    "{{\"ok\":false,\"errorCode\":\"ARGUMENTS_INVALID\",\"flag\":{}}}",
                    escape_json_str(other)
                );
                return EXIT_USAGE_OR_ERROR;
            }
        }
    }
    let paths = resolve_paths_with_chips(None, None, None, chips_flag.as_deref());
    let foundry_dir = foundry_flag
        .map(PathBuf::from)
        .or_else(|| {
            env::var("NN_BROWSER_FOUNDRY_DIR")
                .ok()
                .filter(|s| !s.trim().is_empty())
                .map(PathBuf::from)
        })
        .unwrap_or_else(|| PathBuf::from(browser_modular_chips::DEFAULT_BROWSER_FOUNDRY_DIR));

    let result = match sub {
        "status" => browser_modular_chips::inspect_browser_chips(&paths.chips_dir),
        "sync" => browser_modular_chips::sync_foundry_blessed_browser_chips(&foundry_dir, &paths.chips_dir),
        "permute-check" => browser_modular_chips::run_all_chips_permutation_check(&paths.chips_dir, rounds),
        other => Err(format!("UNKNOWN_CHIPS_SUBCOMMAND: {other}")),
    };
    match result {
        Ok(report) => {
            println!("{report}");
            EXIT_OK
        }
        Err(err) => {
            println!(
                "{{\"ok\":false,\"errorCode\":\"CHIPS_COMMAND_FAILED\",\"message\":{}}}",
                escape_json_str(&err)
            );
            EXIT_VERIFICATION_FAILED
        }
    }
}

fn cmd_foundry(args: &[String]) -> i32 {
    // @table:protocols object=BrowserDecision module=nn-browser
    const FOUNDRY_FLAG_ALIASES: &[(&str, &str)] = &[
        ("--db", "--db-path"),
        ("--foundry", "--foundry-dir"),
    ];
    let sub = args.first().map(String::as_str).unwrap_or("harvest");
    let mut db_flag: Option<String> = None;
    let mut foundry_flag: Option<String> = None;
    let mut chips_flag: Option<String> = None;
    let mut nn_infer_flag: Option<String> = None;
    let mut operator_flag: Option<String> = None;
    let mut run_id_flag: Option<String> = None;
    let mut run_counterfactual = false;
    let mut run_evolve = false;
    let mut run_promote = false;
    let mut limit: usize = 200;
    let mut i = 1;
    while i < args.len() {
        let raw_flag = args[i].as_str();
        let flag = appsdk_table_engine::decide(
            FOUNDRY_FLAG_ALIASES,
            appsdk_table_engine::Mode::Ordered,
            |r| r.0 == raw_flag,
            |r| Ok(r.1),
        )
        .ok()
        .and_then(|rows| rows.into_iter().next())
        .unwrap_or(raw_flag);
        match flag {
            "--db-path" if i + 1 < args.len() => {
                db_flag = Some(args[i + 1].clone());
                i += 2;
            }
            "--foundry-dir" if i + 1 < args.len() => {
                foundry_flag = Some(args[i + 1].clone());
                i += 2;
            }
            "--chips-dir" if i + 1 < args.len() => {
                chips_flag = Some(args[i + 1].clone());
                i += 2;
            }
            "--nn-infer-bin" if i + 1 < args.len() => {
                nn_infer_flag = Some(args[i + 1].clone());
                i += 2;
            }
            "--operator" if i + 1 < args.len() => {
                operator_flag = Some(args[i + 1].clone());
                i += 2;
            }
            "--run-id" if i + 1 < args.len() => {
                run_id_flag = Some(args[i + 1].clone());
                i += 2;
            }
            "--limit" if i + 1 < args.len() => {
                limit = args[i + 1].parse::<usize>().unwrap_or(200).clamp(1, 10_000);
                i += 2;
            }
            "--counterfactual" => {
                run_counterfactual = true;
                i += 1;
            }
            "--evolve" => {
                run_evolve = true;
                run_counterfactual = true;
                i += 1;
            }
            "--promote" => {
                run_promote = true;
                run_evolve = true;
                run_counterfactual = true;
                i += 1;
            }
            other => {
                println!(
                    "{{\"ok\":false,\"errorCode\":\"ARGUMENTS_INVALID\",\"flag\":{}}}",
                    escape_json_str(other)
                );
                return EXIT_USAGE_OR_ERROR;
            }
        }
    }
    let paths = resolve_paths_with_chips(db_flag.as_deref(), None, None, chips_flag.as_deref());
    let foundry_dir = foundry_flag
        .map(PathBuf::from)
        .or_else(|| {
            env::var("NN_BROWSER_FOUNDRY_DIR")
                .ok()
                .filter(|s| !s.trim().is_empty())
                .map(PathBuf::from)
        })
        .unwrap_or_else(|| PathBuf::from(browser_modular_chips::DEFAULT_BROWSER_FOUNDRY_DIR));
    match sub {
        "harvest" => {
            let db = match BrowserDb::open(&paths.db_path) {
                Ok(d) => d,
                Err(e) => {
                    println!(
                        "{{\"ok\":false,\"errorCode\":\"DB_OPEN_ERROR\",\"message\":{}}}",
                        escape_json_str(&e)
                    );
                    return EXIT_USAGE_OR_ERROR;
                }
            };
            match browser_modular_chips::harvest_browser_episodes_to_foundry(
                &db,
                &foundry_dir,
                run_id_flag.as_deref(),
                limit,
            ) {
                Ok(summary) => {
                    if !run_counterfactual && !run_evolve {
                        println!("{}", summary.to_json(&foundry_dir));
                        return EXIT_OK;
                    }
                    let mut out = serde_json::from_str::<Value>(&summary.to_json(&foundry_dir))
                        .unwrap_or_else(|_| json!({"ok": true}));
                    match browser_teacher::amplify_foundry_counterfactual_shards(&foundry_dir) {
                        Ok(amp) => {
                            out["amplify"] =
                                serde_json::from_str::<Value>(&amp.to_json(&foundry_dir))
                                    .unwrap_or(Value::Null);
                        }
                        Err(err) => {
                            println!(
                                "{{\"ok\":false,\"errorCode\":\"FOUNDRY_AMPLIFY_FAILED\",\"message\":{}}}",
                                escape_json_str(&err)
                            );
                            return EXIT_VERIFICATION_FAILED;
                        }
                    }
                    if run_evolve {
                        let sync_chips_opt = if run_promote || chips_flag.is_some() {
                            Some(paths.chips_dir.as_path())
                        } else {
                            None
                        };
                        match browser_teacher::evolve_foundry_operators(
                            &foundry_dir,
                            sync_chips_opt,
                            nn_infer_flag.as_deref().map(Path::new),
                            operator_flag.as_deref(),
                        ) {
                            Ok(report_raw) => {
                                out["evolve"] = serde_json::from_str::<Value>(&report_raw)
                                    .unwrap_or(Value::Null);
                            }
                            Err(err) => {
                                println!(
                                    "{{\"ok\":false,\"errorCode\":\"FOUNDRY_EVOLVE_FAILED\",\"message\":{}}}",
                                    escape_json_str(&err)
                                );
                                return EXIT_VERIFICATION_FAILED;
                            }
                        }
                    }
                    println!("{out}");
                    EXIT_OK
                }
                Err(err) => {
                    println!(
                        "{{\"ok\":false,\"errorCode\":\"FOUNDRY_HARVEST_FAILED\",\"message\":{}}}",
                        escape_json_str(&err)
                    );
                    EXIT_VERIFICATION_FAILED
                }
            }
        }
        "amplify" => match browser_teacher::amplify_foundry_counterfactual_shards(&foundry_dir) {
            Ok(summary) => {
                println!("{}", summary.to_json(&foundry_dir));
                EXIT_OK
            }
            Err(err) => {
                println!(
                    "{{\"ok\":false,\"errorCode\":\"FOUNDRY_AMPLIFY_FAILED\",\"message\":{}}}",
                    escape_json_str(&err)
                );
                EXIT_VERIFICATION_FAILED
            }
        },
        "evolve" => {
            let harvest_val = if db_flag.is_some() || paths.db_path.is_file() {
                let db = match BrowserDb::open(&paths.db_path) {
                    Ok(d) => d,
                    Err(e) => {
                        println!(
                            "{{\"ok\":false,\"errorCode\":\"DB_OPEN_ERROR\",\"message\":{}}}",
                            escape_json_str(&e)
                        );
                        return EXIT_USAGE_OR_ERROR;
                    }
                };
                match browser_modular_chips::harvest_browser_episodes_to_foundry(
                    &db,
                    &foundry_dir,
                    run_id_flag.as_deref(),
                    limit,
                ) {
                    Ok(h) => serde_json::from_str::<Value>(&h.to_json(&foundry_dir)).unwrap_or(Value::Null),
                    Err(err) => {
                        println!(
                            "{{\"ok\":false,\"errorCode\":\"FOUNDRY_HARVEST_FAILED\",\"message\":{}}}",
                            escape_json_str(&err)
                        );
                        return EXIT_VERIFICATION_FAILED;
                    }
                }
            } else {
                Value::Null
            };
            let amplify_val = match browser_teacher::amplify_foundry_counterfactual_shards(&foundry_dir) {
                Ok(a) => serde_json::from_str::<Value>(&a.to_json(&foundry_dir)).unwrap_or(Value::Null),
                Err(err) => {
                    println!(
                        "{{\"ok\":false,\"errorCode\":\"FOUNDRY_AMPLIFY_FAILED\",\"message\":{}}}",
                        escape_json_str(&err)
                    );
                    return EXIT_VERIFICATION_FAILED;
                }
            };
            let sync_chips_opt = if chips_flag.is_some() {
                Some(paths.chips_dir.as_path())
            } else {
                None
            };
            match browser_teacher::evolve_foundry_operators(
                &foundry_dir,
                sync_chips_opt,
                nn_infer_flag.as_deref().map(Path::new),
                operator_flag.as_deref(),
            ) {
                Ok(report_raw) => {
                    let mut out = serde_json::from_str::<Value>(&report_raw)
                        .unwrap_or_else(|_| json!({"ok": true}));
                    out["harvest"] = harvest_val;
                    out["amplify"] = amplify_val;
                    println!("{out}");
                    if out.get("ok").and_then(Value::as_bool) == Some(true) {
                        EXIT_OK
                    } else {
                        EXIT_VERIFICATION_FAILED
                    }
                }
                Err(err) => {
                    println!(
                        "{{\"ok\":false,\"errorCode\":\"FOUNDRY_EVOLVE_FAILED\",\"message\":{}}}",
                        escape_json_str(&err)
                    );
                    EXIT_VERIFICATION_FAILED
                }
            }
        }
        _ => {
            println!(
                "{{\"ok\":false,\"errorCode\":\"UNKNOWN_FOUNDRY_SUBCOMMAND\",\"message\":{}}}",
                escape_json_str(sub)
            );
            EXIT_USAGE_OR_ERROR
        }
    }
}

fn print_help() {
    println!(
        "nn-browser (single-table pure-viewport browser engine)
Usage:
  nn-browser --version [--model <p>] [--driver <p>] [--chips-dir <p>]
  nn-browser telemetry summary [--since-hours 24] [--caller <app>]
  nn-browser search --engine <engine> --query <text> [--top <1..50>] [--follow-next-page|--load-more] [--read-top <1..5>] [--compact] [--db-path <p>]
  nn-browser read --url <http(s)://...> [--profile-id <id>] [--max-chars <n>] [--max-steps <n>] [--db-path <p>]
  nn-browser browse --url <http(s)://...> [--profile-id <id>] [--cards <1..50>] [--drill-top <0..10>] [--filter <kw>] [--max-slides <1..12>] [--comments-top <0..20>] [--max-steps <1..300>] [--resume-token <tok>] [--compact] [--db-path <p>]
  nn-browser run --goal <json-or-file> [--inline-items] [--caller <app>] [--model <p>] [--driver <p>] [--chips-dir <p>] [--teacher-url <u|env>] [--teacher-cmd <p>] [--teacher-model <m>] [--teacher-tau <0..1>] [--teacher-force] [--teacher-timeout-ms <ms>] [--run-id <id>] [--db-path <p>] [--model-path <p>] [--driver-path <p>]
  nn-browser trace --run-id <id> [--db-path <p>] [--items]
  nn-browser memory --split <train|dev|verification> [--db-path <p>] [--rebuild]
  nn-browser doctor --profile-id <isolated-alias>
  nn-browser verify-features [--db-path <p>] [--model-path <p>] [--no-seed]
  nn-browser behavior-report --model-path <p>
  nn-browser table status [--db-path <p>] [--model-path <p>]
  nn-browser table properties
  nn-browser table relations
  nn-browser chips <status|sync|permute-check> [--chips-dir <p>] [--foundry-dir <p>] [--rounds <n>]
  nn-browser foundry <harvest|amplify|evolve> [--db|--db-path <p>] [--foundry|--foundry-dir <p>] [--chips-dir <p>] [--nn-infer-bin <p>] [--operator <op-id>] [--run-id <id>] [--limit <n>] [--counterfactual] [--evolve] [--promote]
  nn-browser flywheel <bootstrap|label|tick|compact|rebucket|status|history|conflicts> [--promote-local] [--dry-run] [--max-incomplete <n>] [--max-failed-episodes <n>] [--vacuum] [--db-path <p>] [--model-path <p>]"
    );
}

fn main() {
    let argv: Vec<String> = env::args().collect();
    if argv.len() < 2 {
        print_help();
        std::process::exit(EXIT_USAGE_OR_ERROR);
    }
    if argv.iter().skip(1).any(|a| a == "--help" || a == "-h") {
        print_help();
        std::process::exit(EXIT_OK);
    }
    if matches!(argv[1].as_str(), "run" | "search" | "read" | "browse" | "verify-features" | "flywheel" | "behavior-report" | "chips" | "foundry") {
        if let Err(error) = browser_tables::validate_policies()
            .and_then(|()| validate_split_bucket_tables())
            .and_then(|()| browser_modular_chips::validate_browser_chip_policies())
            .and_then(|()| browser_teacher::validate_browser_teacher_policies())
        {
            eprintln!("{}", error);
            std::process::exit(EXIT_VERIFICATION_FAILED);
        }
    }
    let code = match argv[1].as_str() {
        "doctor" => cmd_doctor(&argv[2..]),
        "run" => cmd_run(&argv[2..], false, None),
        name if SUBCOMMAND_SPECS.iter().any(|s| s.0 == name) => {
            let (_, kind, allowed) = SUBCOMMAND_SPECS.iter().find(|s| s.0 == name).unwrap();
            shortcut(kind, allowed, &argv[2..]).unwrap_or_else(argument_error)
        }
        "export-baseline" if argv.len() == 2 => {
            match std::io::stdout().lock().write_all(browser_release::BASELINE) {
                Ok(()) => EXIT_OK,
                Err(error) => { eprintln!("{error}"); EXIT_USAGE_OR_ERROR }
            }
        }
        "--version" => cmd_run(&argv[2..], true, None),
        "telemetry" if argv.get(2).map(String::as_str)==Some("summary") => match browser_telemetry::summary(&argv[3..]) {
            Ok(report)=>{println!("{report}");EXIT_OK},
            Err(e)=>{eprintln!("{}",json!({"errorCode":"SUMMARY_ERROR","message":e}));EXIT_USAGE_OR_ERROR}
        },
        "trace" => cmd_trace(&argv[2..]),
        "memory" => match browser_memory::recall(&argv[2..]) {
            Ok(report) => {println!("{}",report); EXIT_OK}
            Err(_) => {eprintln!(r#"{{"errorCode":"MEMORY_RECALL_ERROR"}}"#); EXIT_USAGE_OR_ERROR}
        },
        "verify-features" => cmd_verify_features(&argv[2..]),
        "behavior-report" => match &argv[2..] {
            [flag, path] if flag == "--model-path" => {
                match browser_flywheel::behavior_report(Path::new(path)) {
                    Ok(report) => { println!("{}", report); EXIT_OK }
                    Err(err) => { eprintln!("{}", err); EXIT_VERIFICATION_FAILED }
                }
            }
            _ => { eprintln!("expected --model-path <p>"); EXIT_USAGE_OR_ERROR }
        },
        "table" => cmd_table(&argv[2..]),
        "chips" => cmd_chips(&argv[2..]),
        "foundry" => cmd_foundry(&argv[2..]),
        "flywheel" => cmd_flywheel(&argv[2..]),
        "--help" | "-h" | "help" => {
            print_help();
            EXIT_OK
        }
        other => {
            eprintln!("unknown subcommand: {}", other);
            print_help();
            EXIT_USAGE_OR_ERROR
        }
    };
    std::process::exit(code);
}
