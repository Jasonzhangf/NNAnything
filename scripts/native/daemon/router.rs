//! Pure table-driven unified router for the `nn` CLI and MCP facade.
//!
//! Maps a single first-argument domain selector (`code`, `browser`, `cua`/`computer`, `ai`)
//! and structured JSON payload onto either:
//! - the resident `nn-daemon` Unix Domain Socket (`cua`/`computer`, `ai`, `status`, `state`, `watch`, `events`, `train cua`), or
//! - the existing `nn-code` / `nn-browser` CLI binaries wrapped in the unified response envelope.
//!
//! All discrete routing, parameter allowlists, and exit-code mappings live in declarative
//! `@table:protocols` arrays queried via `appsdk_table_engine::find_rule`.

use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::path::PathBuf;

pub const DEFAULT_SOCKET_ENV: &str = "NN_DAEMON_SOCKET";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DomainRoute {
    Code,
    Browser,
    Cua,
    Ai,
}

impl DomainRoute {
    pub fn as_str(&self) -> &'static str {
        match self {
            DomainRoute::Code => "code",
            DomainRoute::Browser => "browser",
            DomainRoute::Cua => "cua",
            DomainRoute::Ai => "ai",
        }
    }

    pub fn daemon_domain(&self) -> &'static str {
        match self {
            DomainRoute::Code => "code",
            DomainRoute::Browser => "browser",
            DomainRoute::Cua | DomainRoute::Ai => "cua",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct DomainRouteRow {
    alias: &'static str,
    domain: DomainRoute,
    default_transport: &'static str,
}

// @table:protocols object=DomainRoute module=nn_daemon_router protocol=domain_route dir=routing
const DOMAIN_ROUTE_TABLE: &[DomainRouteRow] = &[
    DomainRouteRow { alias: "code", domain: DomainRoute::Code, default_transport: "cli_facade" },
    DomainRouteRow { alias: "browser", domain: DomainRoute::Browser, default_transport: "cli_facade" },
    DomainRouteRow { alias: "cua", domain: DomainRoute::Cua, default_transport: "daemon_uds" },
    DomainRouteRow { alias: "computer", domain: DomainRoute::Cua, default_transport: "daemon_uds" },
    DomainRouteRow { alias: "ai", domain: DomainRoute::Ai, default_transport: "daemon_uds" },
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CodeOpKind {
    Symbols,
    DiscoverVerify,
    Calls,
    ValueFlow,
    Search,
    Git,
    DiffImpact,
    Struct,
    Files,
    Slice,
    Ast,
    Check,
    Unused,
    LocateRead,
    Diagnose,
    Batch,
    Trace,
    Table,
    Flywheel,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct CodeOpRow {
    alias: &'static str,
    cli_op: &'static str,
    kind: CodeOpKind,
    allowed_keys: &'static [&'static str],
}

const CODE_QUERY_KEYS: &[&str] = &[
    "repo",
    "scope",
    "symbol",
    "language",
    "pattern",
    "list",
    "regex",
    "word",
    "compact",
    "full",
    "withTrace",
    "declarationsOnly",
    "includeBody",
    "autoAnchor",
    "contextLines",
    "maxResults",
    "maxDepth",
    "maxSteps",
    "direction",
    "resultMode",
    "anchorFile",
    "anchorLine",
    "anchorColumn",
    "caller",
    "chipsDir",
    "foundryDir",
    "dbPath",
    "model",
];
const CODE_GIT_KEYS: &[&str] = &[
    "subcmd",
    "action",
    "repo",
    "rev",
    "path",
    "maxEntries",
    "compact",
    "caller",
    "dbPath",
];
const CODE_DIFF_IMPACT_KEYS: &[&str] = &[
    "repo",
    "rev",
    "scope",
    "maxDepth",
    "compact",
    "caller",
    "dbPath",
];
const CODE_STRUCT_KEYS: &[&str] = &["repo", "file", "path", "format", "caller", "dbPath"];
const CODE_FILES_KEYS: &[&str] = &[
    "repo",
    "scope",
    "glob",
    "ext",
    "depth",
    "tree",
    "stat",
    "hidden",
    "maxResults",
    "compact",
    "caller",
    "dbPath",
];
const CODE_SLICE_KEYS: &[&str] = &[
    "repo",
    "range",
    "ranges",
    "maxTotalLines",
    "compact",
    "caller",
    "dbPath",
];
const CODE_AST_KEYS: &[&str] = &[
    "repo",
    "scope",
    "pattern",
    "language",
    "selector",
    "strictness",
    "maxResults",
    "compact",
    "caller",
    "dbPath",
];
const CODE_CHECK_KEYS: &[&str] = &[
    "repo",
    "staged",
    "rev",
    "allFiles",
    "scope",
    "config",
    "rule",
    "maxSteps",
    "compact",
    "withTrace",
    "caller",
    "chipsDir",
    "foundryDir",
    "dbPath",
];
const CODE_UNUSED_KEYS: &[&str] = &[
    "repo",
    "scope",
    "symbol",
    "language",
    "anchorFile",
    "anchorLine",
    "ignoreTests",
    "includePublicApi",
    "maxSteps",
    "compact",
    "caller",
    "dbPath",
];
const CODE_LOCATE_READ_KEYS: &[&str] = &[
    "repo",
    "scope",
    "pattern",
    "symbol",
    "regex",
    "word",
    "contextLines",
    "maxTotalLines",
    "compact",
    "caller",
    "dbPath",
];
const CODE_BATCH_KEYS: &[&str] = &[
    "requests",
    "repo",
    "continueOnError",
    "maxRequests",
    "dbPath",
];
const CODE_TRACE_KEYS: &[&str] = &["runId", "last", "repo", "caller", "compact", "dbPath"];
const CODE_TABLE_KEYS: &[&str] = &["action", "repo", "file", "symbol", "limit", "dbPath"];
const CODE_FLYWHEEL_KEYS: &[&str] = &[
    "action",
    "daemonAction",
    "promoteLocal",
    "promote",
    "limit",
    "chipsDir",
    "foundryDir",
    "runId",
    "dbPath",
    "model",
];

// @table:protocols object=CodeOpKind module=nn_daemon_router protocol=code_op dir=dispatch
const CODE_OP_TABLE: &[CodeOpRow] = &[
    CodeOpRow { alias: "symbols", cli_op: "symbols", kind: CodeOpKind::Symbols, allowed_keys: CODE_QUERY_KEYS },
    CodeOpRow { alias: "discover_verify", cli_op: "discover-verify", kind: CodeOpKind::DiscoverVerify, allowed_keys: CODE_QUERY_KEYS },
    CodeOpRow { alias: "discover-verify", cli_op: "discover-verify", kind: CodeOpKind::DiscoverVerify, allowed_keys: CODE_QUERY_KEYS },
    CodeOpRow { alias: "calls", cli_op: "calls", kind: CodeOpKind::Calls, allowed_keys: CODE_QUERY_KEYS },
    CodeOpRow { alias: "value_flow", cli_op: "value-flow", kind: CodeOpKind::ValueFlow, allowed_keys: CODE_QUERY_KEYS },
    CodeOpRow { alias: "value-flow", cli_op: "value-flow", kind: CodeOpKind::ValueFlow, allowed_keys: CODE_QUERY_KEYS },
    CodeOpRow { alias: "search", cli_op: "search", kind: CodeOpKind::Search, allowed_keys: CODE_QUERY_KEYS },
    CodeOpRow { alias: "git", cli_op: "git", kind: CodeOpKind::Git, allowed_keys: CODE_GIT_KEYS },
    CodeOpRow { alias: "diff_impact", cli_op: "diff-impact", kind: CodeOpKind::DiffImpact, allowed_keys: CODE_DIFF_IMPACT_KEYS },
    CodeOpRow { alias: "diff-impact", cli_op: "diff-impact", kind: CodeOpKind::DiffImpact, allowed_keys: CODE_DIFF_IMPACT_KEYS },
    CodeOpRow { alias: "struct", cli_op: "struct", kind: CodeOpKind::Struct, allowed_keys: CODE_STRUCT_KEYS },
    CodeOpRow { alias: "files", cli_op: "files", kind: CodeOpKind::Files, allowed_keys: CODE_FILES_KEYS },
    CodeOpRow { alias: "slice", cli_op: "slice", kind: CodeOpKind::Slice, allowed_keys: CODE_SLICE_KEYS },
    CodeOpRow { alias: "ast", cli_op: "ast", kind: CodeOpKind::Ast, allowed_keys: CODE_AST_KEYS },
    CodeOpRow { alias: "check", cli_op: "check", kind: CodeOpKind::Check, allowed_keys: CODE_CHECK_KEYS },
    CodeOpRow { alias: "unused", cli_op: "unused", kind: CodeOpKind::Unused, allowed_keys: CODE_UNUSED_KEYS },
    CodeOpRow { alias: "locate_read", cli_op: "locate-read", kind: CodeOpKind::LocateRead, allowed_keys: CODE_LOCATE_READ_KEYS },
    CodeOpRow { alias: "locate-read", cli_op: "locate-read", kind: CodeOpKind::LocateRead, allowed_keys: CODE_LOCATE_READ_KEYS },
    // `diagnose` routes to `nn-code check`, which runs the `op-diagnose-rank` NNBIN v2 chip.
    CodeOpRow { alias: "diagnose", cli_op: "check", kind: CodeOpKind::Diagnose, allowed_keys: CODE_CHECK_KEYS },
    CodeOpRow { alias: "batch", cli_op: "batch", kind: CodeOpKind::Batch, allowed_keys: CODE_BATCH_KEYS },
    CodeOpRow { alias: "trace", cli_op: "trace", kind: CodeOpKind::Trace, allowed_keys: CODE_TRACE_KEYS },
    CodeOpRow { alias: "table", cli_op: "table", kind: CodeOpKind::Table, allowed_keys: CODE_TABLE_KEYS },
    CodeOpRow { alias: "flywheel", cli_op: "flywheel", kind: CodeOpKind::Flywheel, allowed_keys: CODE_FLYWHEEL_KEYS },
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BrowserOpKind {
    Run,
    ReachText,
    ExtractItems,
    Search,
    Read,
    FeedCruise,
    Resume,
    Doctor,
    Trace,
    Table,
    Chips,
    Foundry,
    Memory,
    BehaviorReport,
    VerifyFeatures,
    Flywheel,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct BrowserOpRow {
    alias: &'static str,
    cli_op: &'static str,
    kind: BrowserOpKind,
    allowed_keys: &'static [&'static str],
}

const BROWSER_RUN_KEYS: &[&str] = &[
    "goal",
    "goalKind",
    "profileId",
    "url",
    "sourceFamily",
    "maxSteps",
    "maxChars",
    "cruiseSpec",
    "resumeToken",
    "initialScrollY",
    "stopBeforePay",
    "allowNavBack",
    "submitOnEnter",
    "followNextPage",
    "containerFilter",
    "conditions",
    "inlineItems",
    "caller",
    "chipsDir",
    "teacherUrl",
    "teacherCmd",
    "teacherModel",
    "teacherTau",
    "teacherForce",
    "teacherTimeoutMs",
    "runId",
    "dbPath",
    "modelPath",
    "driverPath",
];
const BROWSER_REACH_KEYS: &[&str] = &[
    "profileId",
    "url",
    "expectedValue",
    "maxSteps",
    "dbPath",
    "modelPath",
    "driverPath",
];
const BROWSER_EXTRACT_KEYS: &[&str] = &[
    "profileId",
    "url",
    "targetCount",
    "maxSteps",
    "followNextPage",
    "dbPath",
    "modelPath",
    "driverPath",
];
const BROWSER_SEARCH_KEYS: &[&str] = &[
    "engine",
    "query",
    "top",
    "followNextPage",
    "loadMore",
    "readTop",
    "compact",
    "dbPath",
];
const BROWSER_READ_KEYS: &[&str] = &[
    "profileId",
    "url",
    "maxChars",
    "maxSteps",
    "dbPath",
];
const BROWSER_CRUISE_KEYS: &[&str] = &[
    "profileId",
    "url",
    "cards",
    "drillTop",
    "filter",
    "maxSlides",
    "commentsTop",
    "maxSteps",
    "resumeToken",
    "compact",
    "dbPath",
];
const BROWSER_DOCTOR_KEYS: &[&str] = &["profileId"];
const BROWSER_TRACE_KEYS: &[&str] = &["runId", "items", "dbPath"];
const BROWSER_TABLE_KEYS: &[&str] = &["action", "dbPath", "modelPath"];
const BROWSER_CHIPS_KEYS: &[&str] = &["action", "chipsDir", "foundryDir", "rounds"];
const BROWSER_FOUNDRY_KEYS: &[&str] = &[
    "action",
    "dbPath",
    "foundryDir",
    "chipsDir",
    "nnInferBin",
    "operator",
    "runId",
    "limit",
];
const BROWSER_MEMORY_KEYS: &[&str] = &["split", "dbPath", "rebuild"];
const BROWSER_BEHAVIOR_REPORT_KEYS: &[&str] = &["modelPath"];
const BROWSER_VERIFY_KEYS: &[&str] = &["noSeed", "dbPath", "modelPath"];
const BROWSER_FLYWHEEL_KEYS: &[&str] = &[
    "action",
    "promoteLocal",
    "promote",
    "maxIncomplete",
    "maxFailedEpisodes",
    "vacuum",
    "dbPath",
    "modelPath",
];

// @table:protocols object=BrowserOpKind module=nn_daemon_router protocol=browser_op dir=dispatch
const BROWSER_OP_TABLE: &[BrowserOpRow] = &[
    BrowserOpRow { alias: "run", cli_op: "run", kind: BrowserOpKind::Run, allowed_keys: BROWSER_RUN_KEYS },
    BrowserOpRow { alias: "reach_text", cli_op: "run", kind: BrowserOpKind::ReachText, allowed_keys: BROWSER_REACH_KEYS },
    BrowserOpRow { alias: "reach-text", cli_op: "run", kind: BrowserOpKind::ReachText, allowed_keys: BROWSER_REACH_KEYS },
    BrowserOpRow { alias: "extract_items", cli_op: "run", kind: BrowserOpKind::ExtractItems, allowed_keys: BROWSER_EXTRACT_KEYS },
    BrowserOpRow { alias: "extract-items", cli_op: "run", kind: BrowserOpKind::ExtractItems, allowed_keys: BROWSER_EXTRACT_KEYS },
    BrowserOpRow { alias: "search", cli_op: "search", kind: BrowserOpKind::Search, allowed_keys: BROWSER_SEARCH_KEYS },
    BrowserOpRow { alias: "read", cli_op: "read", kind: BrowserOpKind::Read, allowed_keys: BROWSER_READ_KEYS },
    BrowserOpRow { alias: "page_read", cli_op: "read", kind: BrowserOpKind::Read, allowed_keys: BROWSER_READ_KEYS },
    BrowserOpRow { alias: "page-read", cli_op: "read", kind: BrowserOpKind::Read, allowed_keys: BROWSER_READ_KEYS },
    BrowserOpRow { alias: "browse", cli_op: "browse", kind: BrowserOpKind::FeedCruise, allowed_keys: BROWSER_CRUISE_KEYS },
    BrowserOpRow { alias: "feed_cruise", cli_op: "browse", kind: BrowserOpKind::FeedCruise, allowed_keys: BROWSER_CRUISE_KEYS },
    BrowserOpRow { alias: "feed-cruise", cli_op: "browse", kind: BrowserOpKind::FeedCruise, allowed_keys: BROWSER_CRUISE_KEYS },
    BrowserOpRow { alias: "resume", cli_op: "browse", kind: BrowserOpKind::Resume, allowed_keys: BROWSER_CRUISE_KEYS },
    BrowserOpRow { alias: "doctor", cli_op: "doctor", kind: BrowserOpKind::Doctor, allowed_keys: BROWSER_DOCTOR_KEYS },
    BrowserOpRow { alias: "trace", cli_op: "trace", kind: BrowserOpKind::Trace, allowed_keys: BROWSER_TRACE_KEYS },
    BrowserOpRow { alias: "table", cli_op: "table", kind: BrowserOpKind::Table, allowed_keys: BROWSER_TABLE_KEYS },
    BrowserOpRow { alias: "chips", cli_op: "chips", kind: BrowserOpKind::Chips, allowed_keys: BROWSER_CHIPS_KEYS },
    BrowserOpRow { alias: "foundry", cli_op: "foundry", kind: BrowserOpKind::Foundry, allowed_keys: BROWSER_FOUNDRY_KEYS },
    BrowserOpRow { alias: "memory", cli_op: "memory", kind: BrowserOpKind::Memory, allowed_keys: BROWSER_MEMORY_KEYS },
    BrowserOpRow { alias: "behavior_report", cli_op: "behavior-report", kind: BrowserOpKind::BehaviorReport, allowed_keys: BROWSER_BEHAVIOR_REPORT_KEYS },
    BrowserOpRow { alias: "behavior-report", cli_op: "behavior-report", kind: BrowserOpKind::BehaviorReport, allowed_keys: BROWSER_BEHAVIOR_REPORT_KEYS },
    BrowserOpRow { alias: "verify_features", cli_op: "verify-features", kind: BrowserOpKind::VerifyFeatures, allowed_keys: BROWSER_VERIFY_KEYS },
    BrowserOpRow { alias: "verify-features", cli_op: "verify-features", kind: BrowserOpKind::VerifyFeatures, allowed_keys: BROWSER_VERIFY_KEYS },
    BrowserOpRow { alias: "flywheel", cli_op: "flywheel", kind: BrowserOpKind::Flywheel, allowed_keys: BROWSER_FLYWHEEL_KEYS },
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct ExitCodeRow {
    source: &'static str,
    code_min: u16,
    code_max: u16,
    unified_exit: i32,
    default_error_code: &'static str,
}

// @table:protocols object=ExitCodeRow module=nn_daemon_router protocol=exit_code_map dir=encode
const EXIT_CODE_TABLE: &[ExitCodeRow] = &[
    // Daemon HTTP status mapping
    ExitCodeRow { source: "daemon_http", code_min: 200, code_max: 299, unified_exit: 0, default_error_code: "" },
    ExitCodeRow { source: "daemon_http", code_min: 409, code_max: 409, unified_exit: 3, default_error_code: "STALE_EPOCH" },
    ExitCodeRow { source: "daemon_http", code_min: 400, code_max: 400, unified_exit: 4, default_error_code: "BAD_REQUEST" },
    ExitCodeRow { source: "daemon_http", code_min: 403, code_max: 403, unified_exit: 4, default_error_code: "POLICY_REJECTED" },
    ExitCodeRow { source: "daemon_http", code_min: 422, code_max: 422, unified_exit: 4, default_error_code: "INVALID_PARAMS" },
    // nn-code exit code mapping
    ExitCodeRow { source: "code", code_min: 0, code_max: 0, unified_exit: 0, default_error_code: "" },
    ExitCodeRow { source: "code", code_min: 1, code_max: 1, unified_exit: 1, default_error_code: "NOT_FOUND" },
    ExitCodeRow { source: "code", code_min: 2, code_max: 2, unified_exit: 2, default_error_code: "PARTIAL_OR_TRUNCATED" },
    ExitCodeRow { source: "code", code_min: 4, code_max: 4, unified_exit: 4, default_error_code: "INVALID_PARAMS" },
    // nn-browser exit code mapping (backend exit 1 is bad args/JSON -> unified 4)
    ExitCodeRow { source: "browser", code_min: 0, code_max: 0, unified_exit: 0, default_error_code: "" },
    ExitCodeRow { source: "browser", code_min: 1, code_max: 1, unified_exit: 4, default_error_code: "INVALID_PARAMS" },
    ExitCodeRow { source: "browser", code_min: 2, code_max: 2, unified_exit: 2, default_error_code: "FEATURE_OR_GATE_FAILED" },
    ExitCodeRow { source: "browser", code_min: 3, code_max: 3, unified_exit: 3, default_error_code: "PAUSED_HUMAN" },
    ExitCodeRow { source: "browser", code_min: 4, code_max: 4, unified_exit: 4, default_error_code: "POLICY_REJECTED" },
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct FlagSpecRow {
    key: &'static str,
    flag: &'static str,
    kind: FlagKind,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum FlagKind {
    StringOrCsv,
    Str,
    Bool,
    Int,
}

// @table:protocols object=FlagSpecRow module=nn_daemon_router protocol=code_flag_map dir=encode
const CODE_FLAG_TABLE: &[FlagSpecRow] = &[
    FlagSpecRow { key: "repo", flag: "--repo", kind: FlagKind::Str },
    FlagSpecRow { key: "scope", flag: "--scope", kind: FlagKind::StringOrCsv },
    FlagSpecRow { key: "symbol", flag: "--symbol", kind: FlagKind::StringOrCsv },
    FlagSpecRow { key: "language", flag: "--language", kind: FlagKind::Str },
    FlagSpecRow { key: "pattern", flag: "--pattern", kind: FlagKind::Str },
    FlagSpecRow { key: "list", flag: "--list", kind: FlagKind::Bool },
    FlagSpecRow { key: "regex", flag: "--regex", kind: FlagKind::Bool },
    FlagSpecRow { key: "word", flag: "--word", kind: FlagKind::Bool },
    FlagSpecRow { key: "compact", flag: "--compact", kind: FlagKind::Bool },
    FlagSpecRow { key: "full", flag: "--full", kind: FlagKind::Bool },
    FlagSpecRow { key: "withTrace", flag: "--with-trace", kind: FlagKind::Bool },
    FlagSpecRow { key: "declarationsOnly", flag: "--declarations-only", kind: FlagKind::Bool },
    FlagSpecRow { key: "includeBody", flag: "--include-body", kind: FlagKind::Bool },
    FlagSpecRow { key: "autoAnchor", flag: "--auto-anchor", kind: FlagKind::Bool },
    FlagSpecRow { key: "contextLines", flag: "--context-lines", kind: FlagKind::Int },
    FlagSpecRow { key: "maxResults", flag: "--max-results", kind: FlagKind::Int },
    FlagSpecRow { key: "maxDepth", flag: "--max-depth", kind: FlagKind::Int },
    FlagSpecRow { key: "maxSteps", flag: "--max-steps", kind: FlagKind::Int },
    FlagSpecRow { key: "maxEntries", flag: "--max-entries", kind: FlagKind::Int },
    FlagSpecRow { key: "maxTotalLines", flag: "--max-total-lines", kind: FlagKind::Int },
    FlagSpecRow { key: "direction", flag: "--direction", kind: FlagKind::Str },
    FlagSpecRow { key: "resultMode", flag: "--result-mode", kind: FlagKind::Str },
    FlagSpecRow { key: "anchorFile", flag: "--anchor-file", kind: FlagKind::Str },
    FlagSpecRow { key: "anchorLine", flag: "--anchor-line", kind: FlagKind::Int },
    FlagSpecRow { key: "anchorColumn", flag: "--anchor-column", kind: FlagKind::Int },
    FlagSpecRow { key: "rev", flag: "--rev", kind: FlagKind::Str },
    FlagSpecRow { key: "path", flag: "--path", kind: FlagKind::StringOrCsv },
    FlagSpecRow { key: "file", flag: "--file", kind: FlagKind::Str },
    FlagSpecRow { key: "format", flag: "--format", kind: FlagKind::Str },
    FlagSpecRow { key: "glob", flag: "--glob", kind: FlagKind::Str },
    FlagSpecRow { key: "ext", flag: "--ext", kind: FlagKind::StringOrCsv },
    FlagSpecRow { key: "depth", flag: "--depth", kind: FlagKind::Int },
    FlagSpecRow { key: "tree", flag: "--tree", kind: FlagKind::Bool },
    FlagSpecRow { key: "stat", flag: "--stat", kind: FlagKind::Bool },
    FlagSpecRow { key: "hidden", flag: "--hidden", kind: FlagKind::Bool },
    FlagSpecRow { key: "selector", flag: "--selector", kind: FlagKind::Str },
    FlagSpecRow { key: "strictness", flag: "--strictness", kind: FlagKind::Str },
    FlagSpecRow { key: "staged", flag: "--staged", kind: FlagKind::Bool },
    FlagSpecRow { key: "allFiles", flag: "--all-files", kind: FlagKind::Bool },
    FlagSpecRow { key: "config", flag: "--config", kind: FlagKind::Str },
    FlagSpecRow { key: "rule", flag: "--rule", kind: FlagKind::StringOrCsv },
    FlagSpecRow { key: "ignoreTests", flag: "--ignore-tests", kind: FlagKind::Bool },
    FlagSpecRow { key: "includePublicApi", flag: "--include-public-api", kind: FlagKind::Bool },
    FlagSpecRow { key: "caller", flag: "--caller", kind: FlagKind::Str },
    FlagSpecRow { key: "chipsDir", flag: "--chips-dir", kind: FlagKind::Str },
    FlagSpecRow { key: "foundryDir", flag: "--foundry-dir", kind: FlagKind::Str },
    FlagSpecRow { key: "dbPath", flag: "--db-path", kind: FlagKind::Str },
    FlagSpecRow { key: "model", flag: "--model", kind: FlagKind::Str },
];

// @table:protocols object=FlagSpecRow module=nn_daemon_router protocol=browser_flag_map dir=encode
const BROWSER_FLAG_TABLE: &[FlagSpecRow] = &[
    FlagSpecRow { key: "profileId", flag: "--profile-id", kind: FlagKind::Str },
    FlagSpecRow { key: "url", flag: "--url", kind: FlagKind::Str },
    FlagSpecRow { key: "engine", flag: "--engine", kind: FlagKind::Str },
    FlagSpecRow { key: "query", flag: "--query", kind: FlagKind::Str },
    FlagSpecRow { key: "top", flag: "--top", kind: FlagKind::Int },
    FlagSpecRow { key: "readTop", flag: "--read-top", kind: FlagKind::Int },
    FlagSpecRow { key: "followNextPage", flag: "--follow-next-page", kind: FlagKind::Bool },
    FlagSpecRow { key: "loadMore", flag: "--load-more", kind: FlagKind::Bool },
    FlagSpecRow { key: "maxChars", flag: "--max-chars", kind: FlagKind::Int },
    FlagSpecRow { key: "cards", flag: "--cards", kind: FlagKind::Int },
    FlagSpecRow { key: "drillTop", flag: "--drill-top", kind: FlagKind::Int },
    FlagSpecRow { key: "filter", flag: "--filter", kind: FlagKind::Str },
    FlagSpecRow { key: "maxSlides", flag: "--max-slides", kind: FlagKind::Int },
    FlagSpecRow { key: "commentsTop", flag: "--comments-top", kind: FlagKind::Int },
    FlagSpecRow { key: "maxSteps", flag: "--max-steps", kind: FlagKind::Int },
    FlagSpecRow { key: "resumeToken", flag: "--resume-token", kind: FlagKind::Str },
    FlagSpecRow { key: "compact", flag: "--compact", kind: FlagKind::Bool },
    FlagSpecRow { key: "dbPath", flag: "--db-path", kind: FlagKind::Str },
];

const CODE_GIT_SUBCMDS: &[&str] = &["status", "diff", "log", "show", "blame"];
const CODE_TABLE_ACTIONS: &[&str] = &["status", "query", "episodes", "forget"];
const CODE_FLYWHEEL_ACTIONS: &[&str] = &[
    "status",
    "history",
    "tick",
    "daemon",
    "label",
    "train",
    "bootstrap",
    "chips-status",
    "sync-chips",
    "harvest-foundry",
];
const BROWSER_TABLE_ACTIONS: &[&str] = &["status", "properties", "relations"];
const BROWSER_CHIPS_ACTIONS: &[&str] = &["status", "sync", "permute-check"];
const BROWSER_FOUNDRY_ACTIONS: &[&str] = &["harvest", "amplify", "evolve"];
const BROWSER_MEMORY_SPLITS: &[&str] = &["train", "dev", "verification"];
const BROWSER_FLYWHEEL_ACTIONS: &[&str] = &[
    "status",
    "history",
    "conflicts",
    "bootstrap",
    "label",
    "tick",
    "compact",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RouterError {
    pub exit_code: i32,
    pub error_code: String,
    pub message: String,
    pub domain: Option<String>,
    pub op: Option<String>,
}

impl RouterError {
    pub fn new(exit_code: i32, error_code: &str, message: impl Into<String>) -> Self {
        Self {
            exit_code,
            error_code: error_code.to_string(),
            message: message.into(),
            domain: None,
            op: None,
        }
    }

    pub fn with_context(mut self, domain: &str, op: &str) -> Self {
        self.domain = Some(domain.to_string());
        self.op = Some(op.to_string());
        self
    }

    pub fn to_envelope(&self) -> Value {
        json!({
            "ok": false,
            "domain": self.domain,
            "op": self.op,
            "transport": "router",
            "exitCode": self.exit_code,
            "backendExitCode": Value::Null,
            "httpStatus": Value::Null,
            "epoch": Value::Null,
            "data": Value::Null,
            "errorCode": self.error_code,
            "error": self.message,
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RoutePlan {
    Help,
    Version,
    CliFacadeCommand {
        domain: DomainRoute,
        op: String,
        binary: &'static str,
        args: Vec<String>,
        stdin_payload: Option<String>,
    },
    DaemonUdsRequest {
        domain: String,
        op: String,
        socket_override: Option<PathBuf>,
        method: &'static str,
        path: String,
        body: Option<String>,
        timeout_secs: u64,
    },
    SseStream {
        socket_override: Option<PathBuf>,
        since: u64,
        domain: Option<String>,
    },
    McpServer {
        socket_override: Option<PathBuf>,
    },
}

pub fn lookup_domain(raw: &str) -> Option<(DomainRoute, &'static str)> {
    let key = raw.trim().to_ascii_lowercase();
    appsdk_table_engine::find_rule(DOMAIN_ROUTE_TABLE, |r| r.alias == key)
        .ok()
        .flatten()
        .map(|r| (r.domain, r.default_transport))
}

fn lookup_code_op(raw: &str) -> Option<&'static CodeOpRow> {
    let key = raw.trim().to_ascii_lowercase();
    appsdk_table_engine::find_rule(CODE_OP_TABLE, |r| r.alias == key)
        .ok()
        .flatten()
}

fn lookup_browser_op(raw: &str) -> Option<&'static BrowserOpRow> {
    let key = raw.trim().to_ascii_lowercase();
    appsdk_table_engine::find_rule(BROWSER_OP_TABLE, |r| r.alias == key)
        .ok()
        .flatten()
}

pub fn map_exit_code(source: &str, code: u16) -> (i32, &'static str) {
    match appsdk_table_engine::find_rule(EXIT_CODE_TABLE, |r| {
        r.source == source && code >= r.code_min && code <= r.code_max
    }) {
        Ok(Some(row)) => (row.unified_exit, row.default_error_code),
        _ => (1, "BACKEND_ERROR"),
    }
}

fn take_socket_flag(args: &mut Vec<String>) -> Result<Option<PathBuf>, RouterError> {
    let mut found = None;
    let mut i = 0;
    while i < args.len() {
        if args[i] == "--socket" {
            if i + 1 >= args.len() {
                return Err(RouterError::new(
                    4,
                    "INVALID_PARAMS",
                    "--socket requires a path argument",
                ));
            }
            found = Some(PathBuf::from(args[i + 1].clone()));
            args.drain(i..i + 2);
            continue;
        }
        i += 1;
    }
    Ok(found)
}

fn take_expected_epoch_flag(args: &mut Vec<String>) -> Result<Option<u64>, RouterError> {
    let mut found = None;
    let mut i = 0;
    while i < args.len() {
        if args[i] == "--expected-epoch" {
            if i + 1 >= args.len() {
                return Err(RouterError::new(
                    4,
                    "INVALID_PARAMS",
                    "--expected-epoch requires an unsigned integer",
                ));
            }
            let parsed = args[i + 1].parse::<u64>().map_err(|_| {
                RouterError::new(
                    4,
                    "INVALID_PARAMS",
                    format!("invalid --expected-epoch value: {}", args[i + 1]),
                )
            })?;
            found = Some(parsed);
            args.drain(i..i + 2);
            continue;
        }
        i += 1;
    }
    Ok(found)
}

fn parse_json_object(raw: Option<&str>, domain: &str, op: &str) -> Result<Map<String, Value>, RouterError> {
    let text = match raw {
        None | Some("") => return Ok(Map::new()),
        Some(s) => s,
    };
    let val: Value = serde_json::from_str(text).map_err(|e| {
        RouterError::new(4, "INVALID_JSON", format!("invalid JSON params: {e}"))
            .with_context(domain, op)
    })?;
    match val {
        Value::Object(map) => Ok(map),
        _ => Err(RouterError::new(
            4,
            "INVALID_JSON",
            "params JSON must be an object",
        )
        .with_context(domain, op)),
    }
}

fn validate_allowed_keys(
    params: &Map<String, Value>,
    allowed: &[&str],
    domain: &str,
    op: &str,
) -> Result<(), RouterError> {
    for key in params.keys() {
        if !allowed.iter().any(|a| a == key) {
            return Err(RouterError::new(
                4,
                "UNKNOWN_PARAM",
                format!("unknown parameter `{key}` for `{domain} {op}`"),
            )
            .with_context(domain, op));
        }
    }
    Ok(())
}

fn get_required_non_empty_str<'a>(
    params: &'a Map<String, Value>,
    key: &str,
    error_code: &str,
    domain: &str,
    op: &str,
) -> Result<&'a str, RouterError> {
    let raw = params.get(key).and_then(|v| v.as_str()).unwrap_or("");
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(RouterError::new(
            4,
            error_code,
            format!("missing or empty required parameter `{key}` for `{domain} {op}`"),
        )
        .with_context(domain, op));
    }
    Ok(trimmed)
}

fn get_optional_str<'a>(params: &'a Map<String, Value>, key: &str) -> Result<Option<&'a str>, RouterError> {
    match params.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => Ok(Some(s.as_str())),
        Some(_) => Err(RouterError::new(
            4,
            "INVALID_PARAM_TYPE",
            format!("parameter `{key}` must be a string"),
        )),
    }
}

fn get_optional_bool(params: &Map<String, Value>, key: &str) -> Result<Option<bool>, RouterError> {
    match params.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Bool(b)) => Ok(Some(*b)),
        Some(_) => Err(RouterError::new(
            4,
            "INVALID_PARAM_TYPE",
            format!("parameter `{key}` must be a boolean"),
        )),
    }
}

fn get_optional_u64(params: &Map<String, Value>, key: &str) -> Result<Option<u64>, RouterError> {
    match params.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Number(n)) => n.as_u64().map(Some).ok_or_else(|| {
            RouterError::new(
                4,
                "INVALID_PARAM_TYPE",
                format!("parameter `{key}` must be a non-negative integer"),
            )
        }),
        Some(_) => Err(RouterError::new(
            4,
            "INVALID_PARAM_TYPE",
            format!("parameter `{key}` must be a non-negative integer"),
        )),
    }
}

fn push_flag_value(args: &mut Vec<String>, spec: &FlagSpecRow, val: &Value) -> Result<(), RouterError> {
    if val.is_null() {
        return Ok(());
    }
    match spec.kind {
        FlagKind::Str => {
            let s = val.as_str().ok_or_else(|| {
                RouterError::new(
                    4,
                    "INVALID_PARAM_TYPE",
                    format!("parameter `{}` must be a string", spec.key),
                )
            })?;
            args.push(spec.flag.to_string());
            args.push(s.to_string());
        }
        FlagKind::StringOrCsv => match val {
            Value::String(s) => {
                args.push(spec.flag.to_string());
                args.push(s.clone());
            }
            Value::Array(items) => {
                let mut parts = Vec::with_capacity(items.len());
                for item in items {
                    let s = item.as_str().ok_or_else(|| {
                        RouterError::new(
                            4,
                            "INVALID_PARAM_TYPE",
                            format!("parameter `{}` array items must be strings", spec.key),
                        )
                    })?;
                    parts.push(s.to_string());
                }
                if !parts.is_empty() {
                    args.push(spec.flag.to_string());
                    args.push(parts.join(","));
                }
            }
            _ => {
                return Err(RouterError::new(
                    4,
                    "INVALID_PARAM_TYPE",
                    format!("parameter `{}` must be a string or string array", spec.key),
                ));
            }
        },
        FlagKind::Bool => {
            let b = val.as_bool().ok_or_else(|| {
                RouterError::new(
                    4,
                    "INVALID_PARAM_TYPE",
                    format!("parameter `{}` must be a boolean", spec.key),
                )
            })?;
            if b {
                args.push(spec.flag.to_string());
            }
        }
        FlagKind::Int => {
            let n = val.as_i64().ok_or_else(|| {
                RouterError::new(
                    4,
                    "INVALID_PARAM_TYPE",
                    format!("parameter `{}` must be an integer", spec.key),
                )
            })?;
            args.push(spec.flag.to_string());
            args.push(n.to_string());
        }
    }
    Ok(())
}

pub fn build_code_cli_args(op: &str, params: &Map<String, Value>) -> Result<(Vec<String>, Option<String>), RouterError> {
    let row = lookup_code_op(op).ok_or_else(|| {
        RouterError::new(4, "UNKNOWN_OP", format!("unknown code op `{op}`"))
            .with_context("code", op)
    })?;
    validate_allowed_keys(params, row.allowed_keys, "code", op)?;

    let compact = get_optional_bool(params, "compact")?.unwrap_or(false);
    let full = get_optional_bool(params, "full")?.unwrap_or(false);
    if compact && full {
        return Err(RouterError::new(
            4,
            "CONFLICTING_PARAMS",
            "`compact` and `full` are mutually exclusive",
        )
        .with_context("code", op));
    }

    let mut out = vec![row.cli_op.to_string()];
    let mut stdin_payload = None;
    match row.kind {
        CodeOpKind::Trace => {
            let last = get_optional_bool(params, "last")?.unwrap_or(false);
            if last {
                out.push("--last".to_string());
            } else {
                let run_id = get_required_non_empty_str(params, "runId", "MISSING_RUN_ID", "code", op)?;
                out.push("--run-id".to_string());
                out.push(run_id.to_string());
            }
            for spec in CODE_FLAG_TABLE {
                if matches!(spec.key, "repo" | "caller" | "compact" | "dbPath") {
                    if let Some(val) = params.get(spec.key) {
                        push_flag_value(&mut out, spec, val)
                            .map_err(|e| e.with_context("code", op))?;
                    }
                }
            }
        }
        CodeOpKind::Git => {
            let subcmd = get_optional_str(params, "subcmd")?
                .or(get_optional_str(params, "action")?)
                .unwrap_or("status");
            if !CODE_GIT_SUBCMDS.contains(&subcmd) {
                return Err(RouterError::new(
                    4,
                    "INVALID_ACTION",
                    format!("invalid code git subcommand `{subcmd}`"),
                )
                .with_context("code", op));
            }
            out.push(subcmd.to_string());
            for spec in CODE_FLAG_TABLE {
                if let Some(val) = params.get(spec.key) {
                    push_flag_value(&mut out, spec, val)
                        .map_err(|e| e.with_context("code", op))?;
                }
            }
        }
        CodeOpKind::Slice => {
            if let Some(single) = get_optional_str(params, "range")? {
                out.push("--range".to_string());
                out.push(single.to_string());
            }
            if let Some(Value::Array(items)) = params.get("ranges") {
                for item in items {
                    let s = item.as_str().ok_or_else(|| {
                        RouterError::new(
                            4,
                            "INVALID_PARAM_TYPE",
                            "`ranges` array items must be strings",
                        )
                        .with_context("code", op)
                    })?;
                    out.push("--range".to_string());
                    out.push(s.to_string());
                }
            }
            for spec in CODE_FLAG_TABLE {
                if let Some(val) = params.get(spec.key) {
                    push_flag_value(&mut out, spec, val)
                        .map_err(|e| e.with_context("code", op))?;
                }
            }
        }
        CodeOpKind::Batch => {
            let requests = params.get("requests").ok_or_else(|| {
                RouterError::new(4, "MISSING_REQUESTS", "batch requires `requests` JSON array")
                    .with_context("code", op)
            })?;
            if !requests.is_array() {
                return Err(RouterError::new(
                    4,
                    "INVALID_PARAM_TYPE",
                    "`requests` must be a JSON array",
                )
                .with_context("code", op));
            }
            out.push("--stdin".to_string());
            if get_optional_bool(params, "continueOnError")?.unwrap_or(false) {
                out.push("--continue-on-error".to_string());
            }
            if let Some(max_req) = get_optional_u64(params, "maxRequests")? {
                out.push("--max-requests".to_string());
                out.push(max_req.to_string());
            }
            if let Some(repo) = get_optional_str(params, "repo")? {
                out.push("--repo".to_string());
                out.push(repo.to_string());
            }
            if let Some(db) = get_optional_str(params, "dbPath")? {
                out.push("--db-path".to_string());
                out.push(db.to_string());
            }
            stdin_payload = Some(requests.to_string());
        }
        CodeOpKind::Table => {
            let action = get_optional_str(params, "action")?.unwrap_or("status");
            if !CODE_TABLE_ACTIONS.contains(&action) {
                return Err(RouterError::new(
                    4,
                    "INVALID_ACTION",
                    format!("invalid code table action `{action}`"),
                )
                .with_context("code", op));
            }
            out.push(action.to_string());
            if let Some(repo) = get_optional_str(params, "repo")? {
                out.push("--repo".to_string());
                out.push(repo.to_string());
            }
            if let Some(file) = get_optional_str(params, "file")? {
                out.push("--file".to_string());
                out.push(file.to_string());
            }
            if let Some(symbol) = get_optional_str(params, "symbol")? {
                out.push("--symbol".to_string());
                out.push(symbol.to_string());
            }
            if let Some(limit) = get_optional_u64(params, "limit")? {
                out.push("--limit".to_string());
                out.push(limit.to_string());
            }
            if let Some(db) = get_optional_str(params, "dbPath")? {
                out.push("--db-path".to_string());
                out.push(db.to_string());
            }
        }
        CodeOpKind::Flywheel => {
            let action = get_optional_str(params, "action")?.unwrap_or("status");
            if !CODE_FLYWHEEL_ACTIONS.contains(&action) {
                return Err(RouterError::new(
                    4,
                    "INVALID_ACTION",
                    format!("invalid code flywheel action `{action}`"),
                )
                .with_context("code", op));
            }
            out.push(action.to_string());
            if action == "daemon" {
                let da = get_optional_str(params, "daemonAction")?.unwrap_or("status");
                out.push(da.to_string());
            }
            let promote = get_optional_bool(params, "promoteLocal")?.unwrap_or(false)
                || get_optional_bool(params, "promote")?.unwrap_or(false);
            if promote {
                out.push("--promote-local".to_string());
            }
            if let Some(limit) = get_optional_u64(params, "limit")? {
                out.push("--limit".to_string());
                out.push(limit.to_string());
            }
            if let Some(run_id) = get_optional_str(params, "runId")? {
                out.push("--run-id".to_string());
                out.push(run_id.to_string());
            }
            if let Some(chips) = get_optional_str(params, "chipsDir")? {
                out.push("--chips-dir".to_string());
                out.push(chips.to_string());
            }
            if let Some(foundry) = get_optional_str(params, "foundryDir")? {
                out.push("--foundry-dir".to_string());
                out.push(foundry.to_string());
            }
            if let Some(db) = get_optional_str(params, "dbPath")? {
                out.push("--db-path".to_string());
                out.push(db.to_string());
            }
            if let Some(model) = get_optional_str(params, "model")? {
                out.push("--model".to_string());
                out.push(model.to_string());
            }
        }
        CodeOpKind::Symbols
        | CodeOpKind::DiscoverVerify
        | CodeOpKind::Calls
        | CodeOpKind::ValueFlow
        | CodeOpKind::Search
        | CodeOpKind::DiffImpact
        | CodeOpKind::Struct
        | CodeOpKind::Files
        | CodeOpKind::Ast
        | CodeOpKind::Check
        | CodeOpKind::Unused
        | CodeOpKind::LocateRead
        | CodeOpKind::Diagnose => {
            for spec in CODE_FLAG_TABLE {
                if let Some(val) = params.get(spec.key) {
                    push_flag_value(&mut out, spec, val)
                        .map_err(|e| e.with_context("code", op))?;
                }
            }
        }
    }
    Ok((out, stdin_payload))
}

fn push_browser_common_opts(
    out: &mut Vec<String>,
    params: &Map<String, Value>,
    include_driver: bool,
) -> Result<(), RouterError> {
    if let Some(run_id) = get_optional_str(params, "runId")? {
        out.push("--run-id".to_string());
        out.push(run_id.to_string());
    }
    if let Some(db) = get_optional_str(params, "dbPath")? {
        out.push("--db-path".to_string());
        out.push(db.to_string());
    }
    if let Some(model) = get_optional_str(params, "modelPath")? {
        out.push("--model-path".to_string());
        out.push(model.to_string());
    }
    if include_driver {
        if let Some(driver) = get_optional_str(params, "driverPath")? {
            out.push("--driver-path".to_string());
            out.push(driver.to_string());
        }
    }
    Ok(())
}

pub fn build_browser_cli_args(op: &str, params: &Map<String, Value>) -> Result<Vec<String>, RouterError> {
    let row = lookup_browser_op(op).ok_or_else(|| {
        RouterError::new(4, "UNKNOWN_OP", format!("unknown browser op `{op}`"))
            .with_context("browser", op)
    })?;
    validate_allowed_keys(params, row.allowed_keys, "browser", op)?;

    let mut out = vec![row.cli_op.to_string()];
    match row.kind {
        BrowserOpKind::Run => {
            const RUN_CLI_ONLY: &[&str] = &[
                "runId",
                "dbPath",
                "modelPath",
                "driverPath",
                "inlineItems",
                "caller",
                "chipsDir",
                "teacherUrl",
                "teacherCmd",
                "teacherModel",
                "teacherTau",
                "teacherForce",
                "teacherTimeoutMs",
            ];
            let goal_val = if let Some(nested) = params.get("goal") {
                nested.clone()
            } else {
                let mut goal_obj = Map::new();
                for (k, v) in params {
                    if !RUN_CLI_ONLY.contains(&k.as_str()) {
                        goal_obj.insert(k.clone(), v.clone());
                    }
                }
                Value::Object(goal_obj)
            };
            let goal_obj = goal_val.as_object().ok_or_else(|| {
                RouterError::new(4, "INVALID_GOAL", "`goal` must be a JSON object")
                    .with_context("browser", op)
            })?;
            let profile_id = goal_obj
                .get("profileId")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .unwrap_or("");
            if profile_id.is_empty() {
                return Err(RouterError::new(
                    4,
                    "MISSING_PROFILE_ID",
                    "browser goal requires a non-empty isolated `profileId`",
                )
                .with_context("browser", op));
            }
            out.push("--goal".to_string());
            out.push(goal_val.to_string());
            if get_optional_bool(params, "inlineItems")
                .map_err(|e| e.with_context("browser", op))?
                .unwrap_or(false)
            {
                out.push("--inline-items".to_string());
            }
            if get_optional_bool(params, "teacherForce")
                .map_err(|e| e.with_context("browser", op))?
                .unwrap_or(false)
            {
                out.push("--teacher-force".to_string());
            }
            for (key, flag) in [
                ("caller", "--caller"),
                ("chipsDir", "--chips-dir"),
                ("teacherUrl", "--teacher-url"),
                ("teacherCmd", "--teacher-cmd"),
                ("teacherModel", "--teacher-model"),
            ] {
                if let Some(val) =
                    get_optional_str(params, key).map_err(|e| e.with_context("browser", op))?
                {
                    out.push(flag.to_string());
                    out.push(val.to_string());
                }
            }
            if let Some(tau) = params.get("teacherTau").and_then(|v| v.as_f64()) {
                out.push("--teacher-tau".to_string());
                out.push(tau.to_string());
            }
            if let Some(ms) = get_optional_u64(params, "teacherTimeoutMs")
                .map_err(|e| e.with_context("browser", op))?
            {
                out.push("--teacher-timeout-ms".to_string());
                out.push(ms.to_string());
            }
            push_browser_common_opts(&mut out, params, true)
                .map_err(|e| e.with_context("browser", op))?;
        }
        BrowserOpKind::Search => {
            get_required_non_empty_str(params, "engine", "MISSING_ENGINE", "browser", op)?;
            get_required_non_empty_str(params, "query", "MISSING_QUERY", "browser", op)?;
            for spec in BROWSER_FLAG_TABLE {
                if let Some(val) = params.get(spec.key) {
                    push_flag_value(&mut out, spec, val)
                        .map_err(|e| e.with_context("browser", op))?;
                }
            }
        }
        BrowserOpKind::Read => {
            get_required_non_empty_str(params, "url", "MISSING_URL", "browser", op)?;
            get_required_non_empty_str(params, "profileId", "MISSING_PROFILE_ID", "browser", op)?;
            for spec in BROWSER_FLAG_TABLE {
                if let Some(val) = params.get(spec.key) {
                    push_flag_value(&mut out, spec, val)
                        .map_err(|e| e.with_context("browser", op))?;
                }
            }
        }
        BrowserOpKind::FeedCruise | BrowserOpKind::Resume => {
            get_required_non_empty_str(params, "url", "MISSING_URL", "browser", op)?;
            get_required_non_empty_str(params, "profileId", "MISSING_PROFILE_ID", "browser", op)?;
            if row.kind == BrowserOpKind::Resume {
                get_required_non_empty_str(
                    params,
                    "resumeToken",
                    "MISSING_RESUME_TOKEN",
                    "browser",
                    op,
                )?;
            }
            for spec in BROWSER_FLAG_TABLE {
                if let Some(val) = params.get(spec.key) {
                    push_flag_value(&mut out, spec, val)
                        .map_err(|e| e.with_context("browser", op))?;
                }
            }
        }
        BrowserOpKind::Chips => {
            let action = get_optional_str(params, "action")
                .map_err(|e| e.with_context("browser", op))?
                .unwrap_or("status");
            if !BROWSER_CHIPS_ACTIONS.contains(&action) {
                return Err(RouterError::new(
                    4,
                    "INVALID_ACTION",
                    format!("invalid browser chips action `{action}`"),
                )
                .with_context("browser", op));
            }
            out.push(action.to_string());
            for (key, flag) in [("chipsDir", "--chips-dir"), ("foundryDir", "--foundry-dir")] {
                if let Some(val) =
                    get_optional_str(params, key).map_err(|e| e.with_context("browser", op))?
                {
                    out.push(flag.to_string());
                    out.push(val.to_string());
                }
            }
            if let Some(rounds) =
                get_optional_u64(params, "rounds").map_err(|e| e.with_context("browser", op))?
            {
                out.push("--rounds".to_string());
                out.push(rounds.to_string());
            }
        }
        BrowserOpKind::Foundry => {
            let action = get_optional_str(params, "action")
                .map_err(|e| e.with_context("browser", op))?
                .unwrap_or("harvest");
            if !BROWSER_FOUNDRY_ACTIONS.contains(&action) {
                return Err(RouterError::new(
                    4,
                    "INVALID_ACTION",
                    format!("invalid browser foundry action `{action}`"),
                )
                .with_context("browser", op));
            }
            out.push(action.to_string());
            for (key, flag) in [
                ("dbPath", "--db-path"),
                ("foundryDir", "--foundry-dir"),
                ("chipsDir", "--chips-dir"),
                ("nnInferBin", "--nn-infer-bin"),
                ("operator", "--operator"),
                ("runId", "--run-id"),
            ] {
                if let Some(val) =
                    get_optional_str(params, key).map_err(|e| e.with_context("browser", op))?
                {
                    out.push(flag.to_string());
                    out.push(val.to_string());
                }
            }
            if let Some(limit) =
                get_optional_u64(params, "limit").map_err(|e| e.with_context("browser", op))?
            {
                out.push("--limit".to_string());
                out.push(limit.to_string());
            }
        }
        BrowserOpKind::Memory => {
            let split = get_required_non_empty_str(params, "split", "MISSING_SPLIT", "browser", op)?;
            if !BROWSER_MEMORY_SPLITS.contains(&split) {
                return Err(RouterError::new(
                    4,
                    "INVALID_PARAMS",
                    format!("invalid memory split `{split}`; expected train, dev, or verification"),
                )
                .with_context("browser", op));
            }
            out.push("--split".to_string());
            out.push(split.to_string());
            if get_optional_bool(params, "rebuild")
                .map_err(|e| e.with_context("browser", op))?
                .unwrap_or(false)
            {
                out.push("--rebuild".to_string());
            }
            if let Some(db) =
                get_optional_str(params, "dbPath").map_err(|e| e.with_context("browser", op))?
            {
                out.push("--db-path".to_string());
                out.push(db.to_string());
            }
        }
        BrowserOpKind::BehaviorReport => {
            let model_path = get_required_non_empty_str(
                params,
                "modelPath",
                "MISSING_MODEL_PATH",
                "browser",
                op,
            )?;
            out.push("--model-path".to_string());
            out.push(model_path.to_string());
        }
        BrowserOpKind::ReachText => {
            let profile_id = get_required_non_empty_str(
                params,
                "profileId",
                "MISSING_PROFILE_ID",
                "browser",
                op,
            )?;
            let url = get_required_non_empty_str(params, "url", "MISSING_URL", "browser", op)?;
            let expected = get_required_non_empty_str(
                params,
                "expectedValue",
                "MISSING_EXPECTED_VALUE",
                "browser",
                op,
            )?;
            let max_steps = get_optional_u64(params, "maxSteps")
                .map_err(|e| e.with_context("browser", op))?
                .unwrap_or(3);
            let goal = json!({
                "profileId": profile_id,
                "url": url,
                "maxSteps": max_steps,
                "conditions": [{
                    "id": "visible",
                    "kind": "reach_text",
                    "expectedValue": expected,
                    "required": true,
                }]
            });
            out.push("--goal".to_string());
            out.push(goal.to_string());
            push_browser_common_opts(&mut out, params, true)
                .map_err(|e| e.with_context("browser", op))?;
        }
        BrowserOpKind::ExtractItems => {
            let profile_id = get_required_non_empty_str(
                params,
                "profileId",
                "MISSING_PROFILE_ID",
                "browser",
                op,
            )?;
            let url = get_required_non_empty_str(params, "url", "MISSING_URL", "browser", op)?;
            let target_count = get_optional_u64(params, "targetCount")
                .map_err(|e| e.with_context("browser", op))?
                .unwrap_or(20);
            let max_steps = get_optional_u64(params, "maxSteps")
                .map_err(|e| e.with_context("browser", op))?
                .unwrap_or(48);
            let mut goal = json!({
                "profileId": profile_id,
                "url": url,
                "maxSteps": max_steps,
                "conditions": [{
                    "id": "items",
                    "kind": "extract_items",
                    "targetCount": target_count,
                    "required": true,
                }]
            });
            if let Some(follow) = get_optional_bool(params, "followNextPage")
                .map_err(|e| e.with_context("browser", op))?
            {
                goal["followNextPage"] = Value::Bool(follow);
            }
            out.push("--goal".to_string());
            out.push(goal.to_string());
            push_browser_common_opts(&mut out, params, true)
                .map_err(|e| e.with_context("browser", op))?;
        }
        BrowserOpKind::Doctor => {
            let profile_id = get_required_non_empty_str(
                params,
                "profileId",
                "MISSING_PROFILE_ID",
                "browser",
                op,
            )?;
            out.push("--profile-id".to_string());
            out.push(profile_id.to_string());
        }
        BrowserOpKind::Trace => {
            let run_id =
                get_required_non_empty_str(params, "runId", "MISSING_RUN_ID", "browser", op)?;
            out.push("--run-id".to_string());
            out.push(run_id.to_string());
            if get_optional_bool(params, "items")
                .map_err(|e| e.with_context("browser", op))?
                .unwrap_or(false)
            {
                out.push("--items".to_string());
            }
            if let Some(db) =
                get_optional_str(params, "dbPath").map_err(|e| e.with_context("browser", op))?
            {
                out.push("--db-path".to_string());
                out.push(db.to_string());
            }
        }
        BrowserOpKind::Table => {
            let action = get_optional_str(params, "action")
                .map_err(|e| e.with_context("browser", op))?
                .unwrap_or("status");
            if !BROWSER_TABLE_ACTIONS.contains(&action) {
                return Err(RouterError::new(
                    4,
                    "INVALID_ACTION",
                    format!("invalid browser table action `{action}`"),
                )
                .with_context("browser", op));
            }
            out.push(action.to_string());
            if let Some(db) =
                get_optional_str(params, "dbPath").map_err(|e| e.with_context("browser", op))?
            {
                out.push("--db-path".to_string());
                out.push(db.to_string());
            }
            if let Some(model) =
                get_optional_str(params, "modelPath").map_err(|e| e.with_context("browser", op))?
            {
                out.push("--model-path".to_string());
                out.push(model.to_string());
            }
        }
        BrowserOpKind::VerifyFeatures => {
            if get_optional_bool(params, "noSeed")
                .map_err(|e| e.with_context("browser", op))?
                .unwrap_or(false)
            {
                out.push("--no-seed".to_string());
            }
            if let Some(db) =
                get_optional_str(params, "dbPath").map_err(|e| e.with_context("browser", op))?
            {
                out.push("--db-path".to_string());
                out.push(db.to_string());
            }
            if let Some(model) =
                get_optional_str(params, "modelPath").map_err(|e| e.with_context("browser", op))?
            {
                out.push("--model-path".to_string());
                out.push(model.to_string());
            }
        }
        BrowserOpKind::Flywheel => {
            let action = get_optional_str(params, "action")
                .map_err(|e| e.with_context("browser", op))?
                .unwrap_or("status");
            if !BROWSER_FLYWHEEL_ACTIONS.contains(&action) {
                return Err(RouterError::new(
                    4,
                    "INVALID_ACTION",
                    format!("invalid browser flywheel action `{action}`"),
                )
                .with_context("browser", op));
            }
            out.push(action.to_string());
            let promote = get_optional_bool(params, "promoteLocal")
                .map_err(|e| e.with_context("browser", op))?
                .unwrap_or(false)
                || get_optional_bool(params, "promote")
                    .map_err(|e| e.with_context("browser", op))?
                    .unwrap_or(false);
            if promote {
                out.push("--promote-local".to_string());
            }
            if let Some(n) = get_optional_u64(params, "maxIncomplete")
                .map_err(|e| e.with_context("browser", op))?
            {
                out.push("--max-incomplete".to_string());
                out.push(n.to_string());
            }
            if let Some(n) = get_optional_u64(params, "maxFailedEpisodes")
                .map_err(|e| e.with_context("browser", op))?
            {
                out.push("--max-failed-episodes".to_string());
                out.push(n.to_string());
            }
            if get_optional_bool(params, "vacuum")
                .map_err(|e| e.with_context("browser", op))?
                .unwrap_or(false)
            {
                out.push("--vacuum".to_string());
            }
            if let Some(db) =
                get_optional_str(params, "dbPath").map_err(|e| e.with_context("browser", op))?
            {
                out.push("--db-path".to_string());
                out.push(db.to_string());
            }
            if let Some(model) =
                get_optional_str(params, "modelPath").map_err(|e| e.with_context("browser", op))?
            {
                out.push("--model-path".to_string());
                out.push(model.to_string());
            }
        }
    }
    Ok(out)
}

pub fn route_domain_op(
    raw_domain: &str,
    raw_op: &str,
    params: &Map<String, Value>,
    expected_epoch: Option<u64>,
    socket_override: Option<PathBuf>,
) -> Result<RoutePlan, RouterError> {
    let (domain, _) = lookup_domain(raw_domain).ok_or_else(|| {
        RouterError::new(
            4,
            "UNKNOWN_DOMAIN",
            format!(
                "unknown domain `{raw_domain}`; expected one of: code, browser, cua, computer, ai"
            ),
        )
    })?;
    let op = raw_op.trim();
    if op.is_empty() {
        return Err(RouterError::new(
            4,
            "MISSING_OP",
            format!("missing op for domain `{}`", domain.as_str()),
        ));
    }

    match domain {
        DomainRoute::Code => {
            let (args, stdin_payload) = build_code_cli_args(op, params)?;
            Ok(RoutePlan::CliFacadeCommand {
                domain: DomainRoute::Code,
                op: op.to_string(),
                binary: "nn-code",
                args,
                stdin_payload,
            })
        }
        DomainRoute::Browser => {
            let args = build_browser_cli_args(op, params)?;
            Ok(RoutePlan::CliFacadeCommand {
                domain: DomainRoute::Browser,
                op: op.to_string(),
                binary: "nn-browser",
                args,
                stdin_payload: None,
            })
        }
        DomainRoute::Cua => match op {
            "state" => Ok(RoutePlan::DaemonUdsRequest {
                domain: "cua".to_string(),
                op: "state".to_string(),
                socket_override,
                method: "GET",
                path: "/v1/state/cua".to_string(),
                body: None,
                timeout_secs: 10,
            }),
            "watch" => {
                let mut body_obj = params.clone();
                body_obj.insert("domain".to_string(), Value::String("cua".to_string()));
                Ok(RoutePlan::DaemonUdsRequest {
                    domain: "cua".to_string(),
                    op: "watch".to_string(),
                    socket_override,
                    method: "POST",
                    path: "/v1/watch".to_string(),
                    body: Some(Value::Object(body_obj).to_string()),
                    timeout_secs: 15,
                })
            }
            "train" => Ok(RoutePlan::DaemonUdsRequest {
                domain: "cua".to_string(),
                op: "train".to_string(),
                socket_override,
                method: "POST",
                path: "/v2/train".to_string(),
                body: Some(Value::Object(params.clone()).to_string()),
                timeout_secs: 180,
            }),
            _ => {
                let mut payload = json!({
                    "domain": "cua",
                    "op": op,
                    "args": Value::Object(params.clone()),
                });
                if let Some(ep) = expected_epoch {
                    payload["expectedEpoch"] = Value::from(ep);
                }
                Ok(RoutePlan::DaemonUdsRequest {
                    domain: "cua".to_string(),
                    op: op.to_string(),
                    socket_override,
                    method: "POST",
                    path: "/v1/act".to_string(),
                    body: Some(payload.to_string()),
                    timeout_secs: 120,
                })
            }
        },
        DomainRoute::Ai => {
            let normalized_op = if op.starts_with("ai.") {
                op.to_string()
            } else {
                format!("ai.{op}")
            };
            let mut payload = json!({
                "domain": "cua",
                "op": normalized_op,
                "args": Value::Object(params.clone()),
            });
            if let Some(ep) = expected_epoch {
                payload["expectedEpoch"] = Value::from(ep);
            }
            Ok(RoutePlan::DaemonUdsRequest {
                domain: "ai".to_string(),
                op: normalized_op,
                socket_override,
                method: "POST",
                path: "/v1/act".to_string(),
                body: Some(payload.to_string()),
                timeout_secs: 150,
            })
        }
    }
}

pub fn parse_call_envelope(raw_json: &str, socket_override: Option<PathBuf>) -> Result<RoutePlan, RouterError> {
    let val: Value = serde_json::from_str(raw_json)
        .map_err(|e| RouterError::new(4, "INVALID_JSON", format!("invalid `nn call` JSON: {e}")))?;
    let obj = val.as_object().ok_or_else(|| {
        RouterError::new(4, "INVALID_JSON", "`nn call` payload must be a JSON object")
    })?;
    let domain = obj
        .get("domain")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| RouterError::new(4, "MISSING_DOMAIN", "`nn call` requires `domain`"))?;
    let op = obj
        .get("op")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| RouterError::new(4, "MISSING_OP", "`nn call` requires `op`"))?;
    let params = match obj.get("params").or_else(|| obj.get("args")) {
        None | Some(Value::Null) => Map::new(),
        Some(Value::Object(m)) => m.clone(),
        Some(_) => {
            return Err(RouterError::new(
                4,
                "INVALID_PARAM_TYPE",
                "`params` must be a JSON object",
            ))
        }
    };
    let expected_epoch = match obj.get("expectedEpoch") {
        None | Some(Value::Null) => None,
        Some(Value::Number(n)) => Some(n.as_u64().ok_or_else(|| {
            RouterError::new(4, "INVALID_PARAM_TYPE", "`expectedEpoch` must be an unsigned integer")
        })?),
        Some(_) => {
            return Err(RouterError::new(
                4,
                "INVALID_PARAM_TYPE",
                "`expectedEpoch` must be an unsigned integer",
            ))
        }
    };
    route_domain_op(domain, op, &params, expected_epoch, socket_override)
}

pub fn parse_cli_invocation(raw_args: &[String]) -> Result<RoutePlan, RouterError> {
    if raw_args.is_empty() {
        return Ok(RoutePlan::Help);
    }
    let mut args = raw_args.to_vec();
    let socket_override = take_socket_flag(&mut args)?;
    let expected_epoch = take_expected_epoch_flag(&mut args)?;

    if args.is_empty() {
        return Ok(RoutePlan::Help);
    }
    let first = args.remove(0);
    match first.as_str() {
        "--help" | "-h" | "help" => Ok(RoutePlan::Help),
        "--version" | "-V" | "version" => Ok(RoutePlan::Version),
        "call" => {
            let payload = args.first().map(String::as_str).ok_or_else(|| {
                RouterError::new(4, "MISSING_PARAMS", "Usage: nn call '{\"domain\":\"...\",\"op\":\"...\",\"params\":{...}}'")
            })?;
            parse_call_envelope(payload, socket_override)
        }
        "reply" => {
            let session_id = args
                .first()
                .map(|s| s.trim())
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    RouterError::new(
                        4,
                        "MISSING_SESSION_ID",
                        "Usage: nn reply <sessionId> <message> [--wait-idle-ms <n>] [--wait-for-reply] [--timeout-ms <n>] [--allow-overwrite-draft] [--expected-epoch <n>] [--socket <path>]",
                    )
                })?
                .to_string();
            let message = args
                .get(1)
                .map(|s| s.to_string())
                .filter(|s| !s.trim().is_empty())
                .ok_or_else(|| {
                    RouterError::new(
                        4,
                        "MISSING_MESSAGE",
                        "Usage: nn reply <sessionId> <message>",
                    )
                })?;
            let mut params = Map::new();
            params.insert("to".to_string(), Value::String(session_id));
            params.insert("message".to_string(), Value::String(message));
            let mut i = 2;
            while i < args.len() {
                match args[i].as_str() {
                    "--wait-idle-ms" if i + 1 < args.len() => {
                        let v = args[i + 1].parse::<u64>().map_err(|_| {
                            RouterError::new(4, "INVALID_PARAMS", "invalid --wait-idle-ms value")
                        })?;
                        params.insert("waitIdleMs".to_string(), Value::from(v));
                        i += 2;
                    }
                    "--timeout-ms" if i + 1 < args.len() => {
                        let v = args[i + 1].parse::<u64>().map_err(|_| {
                            RouterError::new(4, "INVALID_PARAMS", "invalid --timeout-ms value")
                        })?;
                        params.insert("timeoutMs".to_string(), Value::from(v));
                        i += 2;
                    }
                    "--wait-for-reply" => {
                        params.insert("waitForReply".to_string(), Value::Bool(true));
                        i += 1;
                    }
                    "--allow-overwrite-draft" => {
                        params.insert("allowOverwriteDraft".to_string(), Value::Bool(true));
                        i += 1;
                    }
                    other => {
                        return Err(RouterError::new(
                            4,
                            "UNKNOWN_PARAM",
                            format!("unknown `nn reply` flag `{other}`"),
                        ));
                    }
                }
            }
            route_domain_op("ai", "deliver", &params, expected_epoch, socket_override)
        }
        "status" => Ok(RoutePlan::DaemonUdsRequest {
            domain: "daemon".to_string(),
            op: "status".to_string(),
            socket_override,
            method: "GET",
            path: "/health".to_string(),
            body: None,
            timeout_secs: 5,
        }),
        "state" => {
            let domain = args.first().map(|s| s.trim().to_ascii_lowercase());
            let path = match domain.as_deref() {
                None | Some("") => "/v1/state".to_string(),
                Some("computer") => "/v1/state/cua".to_string(),
                Some(d @ ("cua" | "code" | "browser")) => format!("/v1/state/{d}"),
                Some(other) => {
                    return Err(RouterError::new(
                        4,
                        "UNKNOWN_DOMAIN",
                        format!("unknown state domain `{other}`; expected cua, code, or browser"),
                    ))
                }
            };
            Ok(RoutePlan::DaemonUdsRequest {
                domain: domain
                    .map(|d| if d == "computer" { "cua".to_string() } else { d })
                    .unwrap_or_else(|| "daemon".to_string()),
                op: "state".to_string(),
                socket_override,
                method: "GET",
                path,
                body: None,
                timeout_secs: 5,
            })
        }
        "watch" => {
            let action = args.first().map(String::as_str).unwrap_or("list");
            if !matches!(action, "add" | "remove" | "list") {
                return Err(RouterError::new(
                    4,
                    "INVALID_ACTION",
                    format!("invalid watch action `{action}`; expected add, remove, or list"),
                ));
            }
            let mut obj = parse_json_object(args.get(1).map(String::as_str), "daemon", "watch")?;
            obj.entry("action".to_string())
                .or_insert_with(|| Value::String(action.to_string()));
            Ok(RoutePlan::DaemonUdsRequest {
                domain: "daemon".to_string(),
                op: format!("watch.{action}"),
                socket_override,
                method: "POST",
                path: "/v1/watch".to_string(),
                body: Some(Value::Object(obj).to_string()),
                timeout_secs: 15,
            })
        }
        "events" => {
            let mut since = 0u64;
            let mut domain: Option<String> = None;
            let mut i = 0;
            while i < args.len() {
                match args[i].as_str() {
                    "--since" if i + 1 < args.len() => {
                        since = args[i + 1].parse::<u64>().map_err(|_| {
                            RouterError::new(4, "INVALID_PARAMS", "invalid --since value")
                        })?;
                        i += 2;
                    }
                    "--domain" if i + 1 < args.len() => {
                        let d = args[i + 1].trim().to_ascii_lowercase();
                        domain = Some(if d == "computer" { "cua".to_string() } else { d });
                        i += 2;
                    }
                    other => {
                        return Err(RouterError::new(
                            4,
                            "UNKNOWN_PARAM",
                            format!("unknown events flag `{other}`"),
                        ));
                    }
                }
            }
            Ok(RoutePlan::SseStream {
                socket_override,
                since,
                domain,
            })
        }
        "train" => {
            let raw_domain = args.first().map(String::as_str).ok_or_else(|| {
                RouterError::new(
                    4,
                    "MISSING_DOMAIN",
                    "Usage: nn train <cua|code|browser> ['<json>']",
                )
            })?;
            let (domain, _) = lookup_domain(raw_domain).ok_or_else(|| {
                RouterError::new(
                    4,
                    "UNKNOWN_DOMAIN",
                    format!("unknown train domain `{raw_domain}`; expected cua, code, or browser"),
                )
            })?;
            let mut params = parse_json_object(args.get(1).map(String::as_str), domain.as_str(), "train")?;
            match domain {
                DomainRoute::Cua => route_domain_op("cua", "train", &params, expected_epoch, socket_override),
                DomainRoute::Code => {
                    params.insert("action".to_string(), Value::String("train".to_string()));
                    route_domain_op("code", "flywheel", &params, None, socket_override)
                }
                DomainRoute::Browser => {
                    params.insert("action".to_string(), Value::String("tick".to_string()));
                    route_domain_op("browser", "flywheel", &params, None, socket_override)
                }
                DomainRoute::Ai => Err(RouterError::new(
                    4,
                    "INVALID_DOMAIN",
                    "use `nn train cua` for desktop AI model training",
                )),
            }
        }
        "trace" => {
            let raw_domain = args.first().map(String::as_str).ok_or_else(|| {
                RouterError::new(4, "MISSING_DOMAIN", "Usage: nn trace <code|browser> '<json>'")
            })?;
            let params = parse_json_object(args.get(1).map(String::as_str), raw_domain, "trace")?;
            match lookup_domain(raw_domain) {
                Some((DomainRoute::Code, _)) => route_domain_op("code", "trace", &params, None, socket_override),
                Some((DomainRoute::Browser, _)) => route_domain_op("browser", "trace", &params, None, socket_override),
                _ => Err(RouterError::new(
                    4,
                    "UNKNOWN_DOMAIN",
                    format!("`nn trace` supports `code` or `browser`, got `{raw_domain}`"),
                )),
            }
        }
        "mcp" => Ok(RoutePlan::McpServer { socket_override }),
        other => {
            if lookup_domain(other).is_none() {
                return Err(RouterError::new(
                    4,
                    "UNKNOWN_DOMAIN",
                    format!(
                        "unknown domain `{other}`; expected one of: code, browser, cua, computer, ai, call, status, state, watch, events, train, trace, mcp"
                    ),
                ));
            }
            let op = args.first().map(String::as_str).ok_or_else(|| {
                RouterError::new(
                    4,
                    "MISSING_OP",
                    format!("Usage: nn {other} <op> ['<json>']"),
                )
            })?;
            let params = parse_json_object(args.get(1).map(String::as_str), other, op)?;
            route_domain_op(other, op, &params, expected_epoch, socket_override)
        }
    }
}

fn extract_error_fields(data: &Value, stderr: &str, default_code: &str) -> (String, String) {
    let code = data
        .get("errorCode")
        .or_else(|| data.get("code"))
        .or_else(|| data.get("error"))
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or(default_code)
        .to_string();
    let msg = data
        .get("message")
        .or_else(|| data.get("error"))
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| {
            let trimmed = stderr.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.to_string())
            }
        })
        .unwrap_or_else(|| code.clone());
    (code, msg)
}

pub fn wrap_facade_response(
    domain: DomainRoute,
    op: &str,
    backend_exit_code: i32,
    stdout: &str,
    stderr: &str,
) -> (i32, Value) {
    let trimmed = stdout.trim();
    let data = if trimmed.is_empty() {
        Value::Null
    } else {
        serde_json::from_str::<Value>(trimmed).unwrap_or_else(|_| Value::String(trimmed.to_string()))
    };
    let source = domain.as_str();
    let code_u16 = u16::try_from(backend_exit_code.max(0)).unwrap_or(1);
    let (mut unified_exit, default_err) = map_exit_code(source, code_u16);
    if domain == DomainRoute::Browser && backend_exit_code == 3 {
        if data.get("status").and_then(|v| v.as_str()) == Some("Unachievable") {
            unified_exit = 1;
        }
    }
    let ok = unified_exit == 0;
    let (error_code, error_msg) = if ok {
        (Value::Null, Value::Null)
    } else {
        let (ec, em) = extract_error_fields(&data, stderr, default_err);
        (Value::String(ec), Value::String(em))
    };
    let envelope = json!({
        "ok": ok,
        "domain": source,
        "op": op,
        "transport": "cli_facade",
        "exitCode": unified_exit,
        "backendExitCode": backend_exit_code,
        "httpStatus": Value::Null,
        "epoch": Value::Null,
        "data": data,
        "errorCode": error_code,
        "error": error_msg,
    });
    (unified_exit, envelope)
}

pub fn wrap_daemon_response(
    domain: &str,
    op: &str,
    http_status: u16,
    body: &str,
) -> (i32, Value) {
    let trimmed = body.trim();
    let data = if trimmed.is_empty() {
        Value::Null
    } else {
        serde_json::from_str::<Value>(trimmed).unwrap_or_else(|_| Value::String(trimmed.to_string()))
    };
    let (unified_exit, default_err) = map_exit_code("daemon_http", http_status);
    let ok = unified_exit == 0;
    let epoch = data
        .get("epoch")
        .or_else(|| data.get("worldEpoch"))
        .cloned()
        .unwrap_or(Value::Null);
    let (error_code, error_msg) = if ok {
        (Value::Null, Value::Null)
    } else {
        let (ec, em) = extract_error_fields(&data, "", default_err);
        (Value::String(ec), Value::String(em))
    };
    let envelope = json!({
        "ok": ok,
        "domain": domain,
        "op": op,
        "transport": "daemon_uds",
        "exitCode": unified_exit,
        "backendExitCode": Value::Null,
        "httpStatus": http_status,
        "epoch": epoch,
        "data": data,
        "errorCode": error_code,
        "error": error_msg,
    });
    (unified_exit, envelope)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(items: &[&str]) -> Vec<String> {
        items.iter().map(|x| (*x).to_string()).collect()
    }

    #[test]
    fn routes_code_symbols_and_rejects_unknown_or_conflicting_params() {
        let plan = parse_cli_invocation(&s(&[
            "code",
            "symbols",
            r#"{"repo":"/tmp/r","scope":["a.rs","b.rs"],"list":true,"compact":true}"#,
        ]))
        .expect("route code symbols");
        match plan {
            RoutePlan::CliFacadeCommand { domain, binary, args, .. } => {
                assert_eq!(domain, DomainRoute::Code);
                assert_eq!(binary, "nn-code");
                assert_eq!(
                    args,
                    s(&["symbols", "--repo", "/tmp/r", "--scope", "a.rs,b.rs", "--list", "--compact"])
                );
            }
            other => panic!("unexpected plan: {other:?}"),
        }

        let err = parse_cli_invocation(&s(&["code", "symbols", r#"{"unknownFlag":1}"#]))
            .expect_err("reject unknown param");
        assert_eq!(err.exit_code, 4);
        assert_eq!(err.error_code, "UNKNOWN_PARAM");

        let conflict = parse_cli_invocation(&s(&["code", "symbols", r#"{"compact":true,"full":true}"#]))
            .expect_err("reject compact+full");
        assert_eq!(conflict.exit_code, 4);
        assert_eq!(conflict.error_code, "CONFLICTING_PARAMS");
    }

    #[test]
    fn routes_browser_reach_text_extract_items_and_requires_profile_id() {
        let reach = parse_cli_invocation(&s(&[
            "browser",
            "reach_text",
            r#"{"profileId":"iso-search","url":"https://example.com","expectedValue":"Example"}"#,
        ]))
        .expect("reach_text");
        match reach {
            RoutePlan::CliFacadeCommand { domain, binary, args, .. } => {
                assert_eq!(domain, DomainRoute::Browser);
                assert_eq!(binary, "nn-browser");
                assert_eq!(args[0], "run");
                assert_eq!(args[1], "--goal");
                let goal: Value = serde_json::from_str(&args[2]).unwrap();
                assert_eq!(goal["profileId"], "iso-search");
                assert_eq!(goal["maxSteps"], 3);
                assert_eq!(goal["conditions"][0]["kind"], "reach_text");
                assert_eq!(goal["conditions"][0]["expectedValue"], "Example");
            }
            other => panic!("unexpected plan: {other:?}"),
        }

        let extract = parse_cli_invocation(&s(&[
            "browser",
            "extract_items",
            r#"{"profileId":"iso-search","url":"https://example.com/list","targetCount":15,"followNextPage":true}"#,
        ]))
        .expect("extract_items");
        match extract {
            RoutePlan::CliFacadeCommand { args, .. } => {
                let goal: Value = serde_json::from_str(&args[2]).unwrap();
                assert_eq!(goal["maxSteps"], 48);
                assert_eq!(goal["followNextPage"], true);
                assert_eq!(goal["conditions"][0]["targetCount"], 15);
            }
            other => panic!("unexpected plan: {other:?}"),
        }

        let missing = parse_cli_invocation(&s(&["browser", "run", r#"{"url":"https://example.com"}"#]))
            .expect_err("require profileId");
        assert_eq!(missing.exit_code, 4);
        assert_eq!(missing.error_code, "MISSING_PROFILE_ID");

        let unknown_key = parse_cli_invocation(&s(&["browser", "doctor", r#"{"profileId":"iso","bogus":true}"#]))
            .expect_err("reject unknown browser param");
        assert_eq!(unknown_key.exit_code, 4);
        assert_eq!(unknown_key.error_code, "UNKNOWN_PARAM");
    }

    #[test]
    fn routes_cua_computer_alias_ai_and_call_envelope() {
        let comp = parse_cli_invocation(&s(&["computer", "state"]))
            .expect("computer state alias");
        match comp {
            RoutePlan::DaemonUdsRequest { domain, method, path, .. } => {
                assert_eq!(domain, "cua");
                assert_eq!(method, "GET");
                assert_eq!(path, "/v1/state/cua");
            }
            other => panic!("unexpected plan: {other:?}"),
        }

        let ai = parse_cli_invocation(&s(&[
            "ai",
            "new_topic",
            r#"{"app":"com.google.GeminiMacOS"}"#,
            "--expected-epoch",
            "42",
        ]))
        .expect("ai new_topic");
        match ai {
            RoutePlan::DaemonUdsRequest { domain, op, path, body, .. } => {
                assert_eq!(domain, "ai");
                assert_eq!(op, "ai.new_topic");
                assert_eq!(path, "/v1/act");
                let parsed: Value = serde_json::from_str(&body.unwrap()).unwrap();
                assert_eq!(parsed["op"], "ai.new_topic");
                assert_eq!(parsed["domain"], "cua");
                assert_eq!(parsed["expectedEpoch"], 42);
            }
            other => panic!("unexpected plan: {other:?}"),
        }

        let call = parse_cli_invocation(&s(&[
            "call",
            r#"{"domain":"code","op":"calls","params":{"repo":".","scope":"src","language":"rust","symbol":"foo","compact":true}}"#,
        ]))
        .expect("nn call");
        match call {
            RoutePlan::CliFacadeCommand { domain, op, args, .. } => {
                assert_eq!(domain, DomainRoute::Code);
                assert_eq!(op, "calls");
                assert_eq!(args[0], "calls");
            }
            other => panic!("unexpected plan: {other:?}"),
        }
    }

    #[test]
    fn rejects_unknown_domain_and_maps_exit_codes_uniformly() {
        let err = parse_cli_invocation(&s(&["planet", "ping", "{}"])).expect_err("unknown domain");
        assert_eq!(err.exit_code, 4);
        assert_eq!(err.error_code, "UNKNOWN_DOMAIN");

        let (exit_409, env_409) = wrap_daemon_response(
            "cua",
            "run_goal",
            409,
            r#"{"ok":false,"errorCode":"STALE_EPOCH","error":"epoch moved","epoch":9}"#,
        );
        assert_eq!(exit_409, 3);
        assert_eq!(env_409["ok"], false);
        assert_eq!(env_409["errorCode"], "STALE_EPOCH");
        assert_eq!(env_409["epoch"], 9);

        let (exit_403, env_403) = wrap_daemon_response(
            "cua",
            "run_goal",
            403,
            r#"{"errorCode":"GUARD_TEXT_MISMATCH","error":"blocked"}"#,
        );
        assert_eq!(exit_403, 4);
        assert_eq!(env_403["errorCode"], "GUARD_TEXT_MISMATCH");

        let (exit_br_1, env_br_1) = wrap_facade_response(
            DomainRoute::Browser,
            "run",
            1,
            r#"{"errorCode":"BAD_GOAL","error":"missing url"}"#,
            "",
        );
        assert_eq!(exit_br_1, 4);
        assert_eq!(env_br_1["errorCode"], "BAD_GOAL");

        let (exit_br_unach, _) = wrap_facade_response(
            DomainRoute::Browser,
            "run",
            3,
            r#"{"status":"Unachievable","error":"not found"}"#,
            "",
        );
        assert_eq!(exit_br_unach, 1);

        let (exit_code_2, _) = wrap_facade_response(
            DomainRoute::Code,
            "value_flow",
            2,
            r#"{"gaps":["VALUE_FLOW_LOCAL_ANCHOR_REQUIRED"]}"#,
            "",
        );
        assert_eq!(exit_code_2, 2);
    }

    #[test]
    fn routes_global_train_and_trace_verbs() {
        let train_cua = parse_cli_invocation(&s(&["train", "cua", r#"{"promote":true}"#])).unwrap();
        assert!(matches!(train_cua, RoutePlan::DaemonUdsRequest { ref path, .. } if path == "/v2/train"));

        let train_code = parse_cli_invocation(&s(&["train", "code", r#"{"promoteLocal":true}"#])).unwrap();
        match train_code {
            RoutePlan::CliFacadeCommand { binary, args, .. } => {
                assert_eq!(binary, "nn-code");
                assert_eq!(args, s(&["flywheel", "train", "--promote-local"]));
            }
            other => panic!("unexpected plan: {other:?}"),
        }

        let train_br = parse_cli_invocation(&s(&["train", "browser", r#"{"promoteLocal":true}"#])).unwrap();
        match train_br {
            RoutePlan::CliFacadeCommand { binary, args, .. } => {
                assert_eq!(binary, "nn-browser");
                assert_eq!(args, s(&["flywheel", "tick", "--promote-local"]));
            }
            other => panic!("unexpected plan: {other:?}"),
        }

        let trace_br = parse_cli_invocation(&s(&["trace", "browser", r#"{"runId":"r1","items":true}"#])).unwrap();
        match trace_br {
            RoutePlan::CliFacadeCommand { binary, args, .. } => {
                assert_eq!(binary, "nn-browser");
                assert_eq!(args, s(&["trace", "--run-id", "r1", "--items"]));
            }
            other => panic!("unexpected plan: {other:?}"),
        }
    }

    #[test]
    fn routes_reply_shorthand_and_preserves_error_message() {
        let plan = parse_cli_invocation(&s(&[
            "reply",
            "sess_abc",
            "done building",
            "--wait-idle-ms",
            "12000",
            "--wait-for-reply",
            "--timeout-ms",
            "45000",
            "--expected-epoch",
            "7",
        ]))
        .expect("nn reply plan");
        match plan {
            RoutePlan::DaemonUdsRequest { domain, op, path, body, .. } => {
                assert_eq!(domain, "ai");
                assert_eq!(op, "ai.deliver");
                assert_eq!(path, "/v1/act");
                let v: Value = serde_json::from_str(&body.unwrap()).unwrap();
                assert_eq!(v["op"], "ai.deliver");
                assert_eq!(v["expectedEpoch"], 7);
                assert_eq!(v["args"]["to"], "sess_abc");
                assert_eq!(v["args"]["message"], "done building");
                assert_eq!(v["args"]["waitIdleMs"], 12000);
                assert_eq!(v["args"]["waitForReply"], true);
                assert_eq!(v["args"]["timeoutMs"], 45000);
            }
            other => panic!("unexpected plan: {other:?}"),
        }

        let missing_msg = parse_cli_invocation(&s(&["reply", "sess_abc"]))
            .expect_err("missing message");
        assert_eq!(missing_msg.exit_code, 4);
        assert_eq!(missing_msg.error_code, "MISSING_MESSAGE");

        let (code, env) = wrap_daemon_response(
            "ai",
            "ai.deliver",
            409,
            r#"{"ok":false,"error":"WINDOW_CHANGED","message":"TARGET_BUSY_GENERATING: still running"}"#,
        );
        assert_eq!(code, 3);
        assert_eq!(env["errorCode"], "WINDOW_CHANGED");
        assert_eq!(env["error"], "TARGET_BUSY_GENERATING: still running");
    }

    #[test]
    fn routes_extended_code_ops_and_batch_stdin() {
        let git_plan = parse_cli_invocation(&s(&[
            "code",
            "git",
            r#"{"subcmd":"log","repo":".","maxEntries":5,"compact":true}"#,
        ]))
        .expect("git");
        match git_plan {
            RoutePlan::CliFacadeCommand { binary, args, stdin_payload, .. } => {
                assert_eq!(binary, "nn-code");
                assert_eq!(args, s(&["git", "log", "--repo", ".", "--compact", "--max-entries", "5"]));
                assert!(stdin_payload.is_none());
            }
            other => panic!("unexpected plan: {other:?}"),
        }

        let struct_plan = parse_cli_invocation(&s(&[
            "code",
            "struct",
            r#"{"repo":".","file":"Cargo.toml","path":"package.name"}"#,
        ]))
        .expect("struct");
        match struct_plan {
            RoutePlan::CliFacadeCommand { args, .. } => {
                assert_eq!(args, s(&["struct", "--repo", ".", "--path", "package.name", "--file", "Cargo.toml"]));
            }
            other => panic!("unexpected plan: {other:?}"),
        }

        let locate_plan = parse_cli_invocation(&s(&[
            "code",
            "locate-read",
            r#"{"repo":".","scope":"scripts/native","symbol":"main","contextLines":4,"compact":true}"#,
        ]))
        .expect("locate-read");
        match locate_plan {
            RoutePlan::CliFacadeCommand { args, .. } => {
                assert_eq!(args[0], "locate-read");
                assert!(args.contains(&"--symbol".to_string()));
                assert!(args.contains(&"--context-lines".to_string()));
            }
            other => panic!("unexpected plan: {other:?}"),
        }

        let diag_plan = parse_cli_invocation(&s(&[
            "code",
            "diagnose",
            r#"{"repo":".","staged":true,"compact":true}"#,
        ]))
        .expect("diagnose");
        match diag_plan {
            RoutePlan::CliFacadeCommand { args, .. } => {
                assert_eq!(args[0], "check");
                assert!(args.contains(&"--staged".to_string()));
            }
            other => panic!("unexpected plan: {other:?}"),
        }

        let batch_plan = parse_cli_invocation(&s(&[
            "code",
            "batch",
            r#"{"repo":".","continueOnError":true,"requests":[{"id":"1","cmd":"files","args":{"scope":"."}}]}"#,
        ]))
        .expect("batch");
        match batch_plan {
            RoutePlan::CliFacadeCommand { args, stdin_payload, .. } => {
                assert_eq!(args, s(&["batch", "--stdin", "--continue-on-error", "--repo", "."]));
                let parsed: Value = serde_json::from_str(&stdin_payload.unwrap()).unwrap();
                assert_eq!(parsed[0]["id"], "1");
            }
            other => panic!("unexpected plan: {other:?}"),
        }
    }

    #[test]
    fn routes_browser_b1_b6_ops_and_requires_resume_token() {
        let cruise_plan = parse_cli_invocation(&s(&[
            "browser",
            "feed_cruise",
            r#"{"profileId":"iso-search","url":"https://example.com/feed","cards":10,"drillTop":2,"commentsTop":5}"#,
        ]))
        .expect("feed_cruise");
        match cruise_plan {
            RoutePlan::CliFacadeCommand { binary, args, .. } => {
                assert_eq!(binary, "nn-browser");
                assert_eq!(args[0], "browse");
                assert!(args.contains(&"--cards".to_string()));
                assert!(args.contains(&"--drill-top".to_string()));
                assert!(args.contains(&"--comments-top".to_string()));
            }
            other => panic!("unexpected plan: {other:?}"),
        }

        let missing_tok = parse_cli_invocation(&s(&[
            "browser",
            "resume",
            r#"{"profileId":"iso-search","url":"https://example.com/feed"}"#,
        ]))
        .expect_err("missing resumeToken");
        assert_eq!(missing_tok.exit_code, 4);
        assert_eq!(missing_tok.error_code, "MISSING_RESUME_TOKEN");

        let resume_plan = parse_cli_invocation(&s(&[
            "browser",
            "resume",
            r#"{"profileId":"iso-search","url":"https://example.com/feed","resumeToken":"rt_123"}"#,
        ]))
        .expect("resume");
        match resume_plan {
            RoutePlan::CliFacadeCommand { args, .. } => {
                assert_eq!(args[0], "browse");
                assert!(args.contains(&"--resume-token".to_string()));
                assert!(args.contains(&"rt_123".to_string()));
            }
            other => panic!("unexpected plan: {other:?}"),
        }

        let chips_plan = parse_cli_invocation(&s(&[
            "browser",
            "chips",
            r#"{"action":"status"}"#,
        ]))
        .expect("chips");
        match chips_plan {
            RoutePlan::CliFacadeCommand { args, .. } => {
                assert_eq!(args, s(&["chips", "status"]));
            }
            other => panic!("unexpected plan: {other:?}"),
        }
    }
}
