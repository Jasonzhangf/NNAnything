//! Table-driven AI Desktop App Capability Registry, 7-State Perception FSM,
//! and Unified Single-Request `ai.*` Operations for `nn-daemon`.

use crate::cua::ax_diff::{diff_ax_trees, AxStateDelta};
use crate::cua::candidate_ir::{project_candidates, GoalContext, ProjectOptions};
use crate::cua::engine::CuaEngine;
use crate::cua::platform::PlatformBackend;
use crate::cua::types::{
    AxNode, AxTreeResult, CuaError, CuaErrorCode, OcrResult, OpRequest, OpenPanelResult,
    WindowBounds, WindowInfo,
};
use crate::daemon::store::SessionRouteRecord;
use crate::sha256::short_id_hex;
use base64::{engine::general_purpose::STANDARD as BASE64_STD, Engine as _};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::io::{Read, Write};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, TcpStream, ToSocketAddrs};
use std::process::{Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};

const DEFAULT_ASK_TIMEOUT_MS: u64 = 90_000;
const DEFAULT_POLL_MS: u64 = 800;
const MAX_ASK_TIMEOUT_MS: u64 = 600_000;
const MIN_POLL_MS: u64 = 50;
const MAX_POLL_MS: u64 = 5_000;
pub const DEFAULT_SESSION_TTL_SEC: u64 = 86_400;
const MIN_QUIET_TICKS_FOR_COMPLETION: u32 = 2;
const COPY_SETTLE_MS: u64 = 120;
const PANEL_SETTLE_MS: u64 = 250;
const UI_SETTLE_MS: u64 = 200;
const MAX_HTTP_RESPONSE_BYTES: usize = 8 * 1024 * 1024;
const NATIVE_HTTP_TIMEOUT: Duration = Duration::from_secs(15);
const NN_DECIDE_THRESHOLD: f64 = 0.55;

const DOUBAO_ALIASES: &[&str] = &["doubao", "豆包", "豆包工作", "pc.doubao"];
const DOUBAO_STOP: &[&str] = &["停止生成", "停止回答", "停止", "stop generating", "stop"];
const DOUBAO_COPY: &[&str] = &["复制全文", "复制代码", "复制", "copy"];
const DOUBAO_REGEN: &[&str] = &["重新生成", "重新回答", "再试一次", "regenerate", "retry"];
const DOUBAO_NEW_TOPIC: &[&str] = &["新工作任务", "新对话", "新建对话", "发起新对话", "new chat", "new topic"];
const DOUBAO_CHOICE: &[&str] = &["请选择", "选择一项", "推荐", "choose", "select an option"];
const DOUBAO_APPROVAL: &[&str] = &[
    "允许一次", "始终允许", "继续执行", "批准", "允许", "同意", "拒绝", "不同意",
    "proceed", "allow", "approve", "deny", "reject",
];
const DOUBAO_INPUT: &[&str] = &["请输入", "请提供", "请补充", "需要你提供", "please provide", "enter your"];
const DOUBAO_ERROR: &[&str] = &[
    "生成失败", "请求失败", "网络错误", "网络异常", "服务异常", "超出配额", "错误：",
    "something went wrong", "network error", "rate limit", "quota exceeded",
];
const DOUBAO_SEND: &[&str] = &["发送", "send", "submit"];
const DOUBAO_ATTACH_FOLDER: &[&str] = &["添加文件夹", "选择文件夹", "打开文件夹", "add folder", "attach folder"];
const DOUBAO_ATTACH_MENU: &[&str] = &["附件", "添加", "工具", "attach", "upload", "add", "+"];
const DOUBAO_COMPOSER: &[&str] = &["发消息", "输入消息", "请输入", "message", "ask", "type a message"];
const DOUBAO_COMPOSER_PLACEHOLDERS: &[&str] = &[
    "把任务交给豆包工作，/ 使用技能或 @ 添加资料",
    "把任务交给豆包工作， / 使用技能或 @ 添加资料",
    "把任务交给豆包工作",
    "发消息或创建任务... / 使用技能 @ 添加资料",
    "发消息或创建任务...",
    "发消息...",
    "发消息",
    "输入消息...",
    "请输入...",
];
const DOUBAO_GENERATING_STATUS: &[&str] = &["正在思考", "思考中", "正在生成", "生成中", "thinking...", "generating..."];
const DOUBAO_SESSION_SEARCH: &[&str] = &["搜索", "search", "查找"];
const DOUBAO_SIDEBAR_TOGGLE: &[&str] = &["展开侧边栏", "侧边栏", "sidebar"];

const GEMINI_ALIASES: &[&str] = &["gemini", "geminimacos", "google gemini"];
const GEMINI_STOP: &[&str] = &["stop response", "stop generating", "stop", "cancel", "停止生成", "停止"];
const GEMINI_COPY: &[&str] = &["copy response", "copy code", "copy", "复制"];
const GEMINI_REGEN: &[&str] = &["regenerate", "try again", "redo", "retry", "重新生成", "重试"];
const GEMINI_NEW_TOPIC: &[&str] = &["new chat", "new conversation", "new topic", "新对话", "新建对话"];
const GEMINI_CHOICE: &[&str] = &["choose an option", "select one", "select an option", "pick one", "请选择", "推荐"];
const GEMINI_APPROVAL: &[&str] = &[
    "proceed", "allow once", "always allow", "allow", "approve", "accept", "deny", "reject", "decline",
    "允许", "批准", "拒绝", "继续执行",
];
const GEMINI_INPUT: &[&str] = &[
    "please provide", "enter your", "type your", "need your input", "missing required",
    "请输入", "请提供", "请补充",
];
const GEMINI_ERROR: &[&str] = &[
    "something went wrong", "network error", "rate limit", "quota exceeded", "request failed",
    "couldn't load", "unable to generate", "请求失败", "网络错误", "生成失败",
];
const GEMINI_SEND: &[&str] = &["send message", "send prompt", "send", "submit", "发送"];
const GEMINI_ATTACH_FOLDER: &[&str] = &[
    "folders", "connect folders", "connect folder", "add new folder", "add folder",
    "attach folder", "select folder", "open folder", "连接文件夹", "添加文件夹",
    "选择文件夹", "打开文件夹",
];
const GEMINI_ATTACH_MENU_ITEMS: &[&str] = &[
    "add new folder", "connect folders", "connect folder", "add folder", "attach folder",
    "select folder", "open folder", "连接文件夹", "添加文件夹", "选择文件夹", "打开文件夹",
];
const GEMINI_ATTACH_MENU: &[&str] = &[
    "folders", "connect folders", "attach", "tools", "add", "添加", "附件", "工具", "+",
];
const GEMINI_FOLDER_MODE_TRIGGERS: &[&str] = &["chat-input-mode-assign", "task"];
const EMPTY_KEYWORDS: &[&str] = &[];
const GEMINI_COMPOSER: &[&str] = &["ask gemini", "enter a prompt", "message gemini", "prompt", "type a message", "输入"];
const GEMINI_COMPOSER_PLACEHOLDERS: &[&str] = &["ask gemini", "enter a prompt", "message gemini"];
const GEMINI_GENERATING_STATUS: &[&str] = &["thinking...", "generating...", "working...", "正在思考", "正在生成"];
const GEMINI_SESSION_SEARCH: &[&str] = &["sidebar_header_search", "search", "搜索"];
const GEMINI_SIDEBAR_TOGGLE: &[&str] = &["sidebar_toggle", "toggle sidebar", "show sidebar"];

const AGY_ALIASES: &[&str] = &["antigravity", "agy", "google antigravity"];
const AGY_STOP: &[&str] = &["stop generating", "stop", "cancel", "interrupt", "停止生成", "停止"];
const AGY_COPY: &[&str] = &["copy", "copy code", "copy response", "复制"];
const AGY_REGEN: &[&str] = &["regenerate", "retry", "rerun", "try again", "重新生成", "重试"];
const AGY_NEW_TOPIC: &[&str] = &[
    "new conversation", "new chat", "new topic", "start conversation", "新建对话", "新对话",
];
const AGY_CHOICE: &[&str] = &[
    "select an option", "choose an option", "choose one", "pick an option", "recommended",
    "请选择", "推荐",
];
const AGY_APPROVAL: &[&str] = &[
    "proceed", "allow once", "always allow", "allow", "approve", "accept", "run command",
    "deny", "reject", "decline", "允许", "批准", "拒绝", "继续执行",
];
const AGY_INPUT: &[&str] = &[
    "please provide", "enter your", "type your", "clarify", "need your input",
    "请输入", "请提供", "请补充",
];
const AGY_ERROR: &[&str] = &[
    "something went wrong", "network error", "rate limit", "quota exceeded", "request failed",
    "error:", "failed to", "请求失败", "网络错误", "生成失败",
];
const AGY_SEND: &[&str] = &["send", "submit", "run", "发送", "提交"];
const AGY_ATTACH_FOLDER: &[&str] = &[
    "add folder", "attach folder", "open folder", "open workspace", "select folder",
    "添加文件夹", "打开文件夹", "选择文件夹",
];
const AGY_ATTACH_MENU: &[&str] = &["attach", "add", "open", "workspace", "tools", "添加", "附件", "+"];
const AGY_COMPOSER: &[&str] = &["ask anything", "message", "prompt", "type a message", "send a message", "输入"];
const AGY_COMPOSER_PLACEHOLDERS: &[&str] = &[
    "ask anything",
    "ask anything, @ to mention, / for workflows",
    "send a message",
];
const AGY_GENERATING_STATUS: &[&str] = &["thinking", "generating", "running", "working...", "正在思考", "正在生成"];
const AGY_SESSION_SEARCH: &[&str] = &["搜索项目或历史会话", "搜索历史会话", "search conversations", "search"];
const AGY_SIDEBAR_TOGGLE: &[&str] = &["toggle sidebar", "侧边栏", "sidebar"];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NativeTopicApi {
    AntigravityConversationService,
    Cua,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FolderMethod {
    OpenPanel,
    PromptTool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AiAppSpec {
    pub bundle_id: &'static str,
    pub display_name: &'static str,
    pub aliases: &'static [&'static str],
    pub needs_manual_ax: bool,
    pub native_topic_api: NativeTopicApi,
    pub supports_attach_folder: bool,
    pub folder_method: FolderMethod,
    pub folder_tool_prefix: &'static str,
    pub uses_paste_input: bool,
    pub submit_key: &'static str,
    pub stop_keywords: &'static [&'static str],
    pub copy_keywords: &'static [&'static str],
    pub regenerate_keywords: &'static [&'static str],
    pub new_topic_keywords: &'static [&'static str],
    pub choice_keywords: &'static [&'static str],
    pub approval_keywords: &'static [&'static str],
    pub input_keywords: &'static [&'static str],
    pub error_keywords: &'static [&'static str],
    pub send_keywords: &'static [&'static str],
    pub attach_folder_keywords: &'static [&'static str],
    pub attach_menu_keywords: &'static [&'static str],
    pub attach_menu_item_keywords: &'static [&'static str],
    pub folder_mode_keywords: &'static [&'static str],
    pub composer_keywords: &'static [&'static str],
    pub composer_placeholders: &'static [&'static str],
    pub generating_status_keywords: &'static [&'static str],
    pub session_search_keywords: &'static [&'static str],
    pub session_item_id_prefix: &'static str,
    pub sidebar_toggle_keywords: &'static [&'static str],
    pub project_filter_prefix: &'static str,
}

// @table:protocols object=AiDesktopApp module=nn_daemon_ai_apps protocol=ai_app_capability dir=routing
pub const AI_APP_CAPABILITY_TABLE: &[AiAppSpec] = &[
    AiAppSpec {
        bundle_id: "com.work.pc.doubao",
        display_name: "豆包工作",
        aliases: DOUBAO_ALIASES,
        needs_manual_ax: true,
        native_topic_api: NativeTopicApi::Cua,
        supports_attach_folder: false,
        folder_method: FolderMethod::OpenPanel,
        folder_tool_prefix: "",
        uses_paste_input: true,
        submit_key: "return",
        stop_keywords: DOUBAO_STOP,
        copy_keywords: DOUBAO_COPY,
        regenerate_keywords: DOUBAO_REGEN,
        new_topic_keywords: DOUBAO_NEW_TOPIC,
        choice_keywords: DOUBAO_CHOICE,
        approval_keywords: DOUBAO_APPROVAL,
        input_keywords: DOUBAO_INPUT,
        error_keywords: DOUBAO_ERROR,
        send_keywords: DOUBAO_SEND,
        attach_folder_keywords: DOUBAO_ATTACH_FOLDER,
        attach_menu_keywords: DOUBAO_ATTACH_MENU,
        attach_menu_item_keywords: DOUBAO_ATTACH_FOLDER,
        folder_mode_keywords: EMPTY_KEYWORDS,
        composer_keywords: DOUBAO_COMPOSER,
        composer_placeholders: DOUBAO_COMPOSER_PLACEHOLDERS,
        generating_status_keywords: DOUBAO_GENERATING_STATUS,
        session_search_keywords: DOUBAO_SESSION_SEARCH,
        session_item_id_prefix: "",
        sidebar_toggle_keywords: DOUBAO_SIDEBAR_TOGGLE,
        project_filter_prefix: "",
    },
    AiAppSpec {
        bundle_id: "com.google.GeminiMacOS",
        display_name: "Gemini",
        aliases: GEMINI_ALIASES,
        needs_manual_ax: false,
        native_topic_api: NativeTopicApi::Cua,
        supports_attach_folder: true,
        folder_method: FolderMethod::OpenPanel,
        folder_tool_prefix: "client:connect_folders",
        uses_paste_input: true,
        submit_key: "return",
        stop_keywords: GEMINI_STOP,
        copy_keywords: GEMINI_COPY,
        regenerate_keywords: GEMINI_REGEN,
        new_topic_keywords: GEMINI_NEW_TOPIC,
        choice_keywords: GEMINI_CHOICE,
        approval_keywords: GEMINI_APPROVAL,
        input_keywords: GEMINI_INPUT,
        error_keywords: GEMINI_ERROR,
        send_keywords: GEMINI_SEND,
        attach_folder_keywords: GEMINI_ATTACH_FOLDER,
        attach_menu_keywords: GEMINI_ATTACH_MENU,
        attach_menu_item_keywords: GEMINI_ATTACH_MENU_ITEMS,
        folder_mode_keywords: GEMINI_FOLDER_MODE_TRIGGERS,
        composer_keywords: GEMINI_COMPOSER,
        composer_placeholders: GEMINI_COMPOSER_PLACEHOLDERS,
        generating_status_keywords: GEMINI_GENERATING_STATUS,
        session_search_keywords: GEMINI_SESSION_SEARCH,
        session_item_id_prefix: "sidebar.conversation.",
        sidebar_toggle_keywords: GEMINI_SIDEBAR_TOGGLE,
        project_filter_prefix: "",
    },
    AiAppSpec {
        bundle_id: "com.google.antigravity",
        display_name: "Antigravity",
        aliases: AGY_ALIASES,
        needs_manual_ax: true,
        native_topic_api: NativeTopicApi::AntigravityConversationService,
        supports_attach_folder: true,
        folder_method: FolderMethod::OpenPanel,
        folder_tool_prefix: "",
        uses_paste_input: true,
        submit_key: "return",
        stop_keywords: AGY_STOP,
        copy_keywords: AGY_COPY,
        regenerate_keywords: AGY_REGEN,
        new_topic_keywords: AGY_NEW_TOPIC,
        choice_keywords: AGY_CHOICE,
        approval_keywords: AGY_APPROVAL,
        input_keywords: AGY_INPUT,
        error_keywords: AGY_ERROR,
        send_keywords: AGY_SEND,
        attach_folder_keywords: AGY_ATTACH_FOLDER,
        attach_menu_keywords: AGY_ATTACH_MENU,
        attach_menu_item_keywords: AGY_ATTACH_FOLDER,
        folder_mode_keywords: EMPTY_KEYWORDS,
        composer_keywords: AGY_COMPOSER,
        composer_placeholders: AGY_COMPOSER_PLACEHOLDERS,
        generating_status_keywords: AGY_GENERATING_STATUS,
        session_search_keywords: AGY_SESSION_SEARCH,
        session_item_id_prefix: "",
        sidebar_toggle_keywords: AGY_SIDEBAR_TOGGLE,
        project_filter_prefix: "筛选",
    },
];

pub fn ai_app_capability_table() -> &'static [AiAppSpec] {
    AI_APP_CAPABILITY_TABLE
}

pub fn lookup_ai_app(bundle_id: &str) -> Option<&'static AiAppSpec> {
    let key = bundle_id.trim();
    if key.is_empty() {
        return None;
    }
    appsdk_table_engine::find_rule(AI_APP_CAPABILITY_TABLE, |row| row.bundle_id == key)
        .ok()
        .flatten()
}

pub fn resolve_ai_app(selector: &str) -> Option<&'static AiAppSpec> {
    let trimmed = selector.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Some(exact) = lookup_ai_app(trimmed) {
        return Some(exact);
    }
    let lower = trimmed.to_lowercase();
    appsdk_table_engine::find_rule(AI_APP_CAPABILITY_TABLE, |row| {
        row.bundle_id.to_lowercase() == lower
            || row.display_name.to_lowercase() == lower
            || row.aliases.iter().any(|a| *a == lower)
    })
    .ok()
    .flatten()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AiTurnState {
    Idle,
    Generating,
    Completed,
    NeedsChoice,
    NeedsInput,
    NeedsApproval,
    Error,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AiStateMeta {
    pub state: AiTurnState,
    pub wire: &'static str,
    pub sse_event: &'static str,
    pub needs_user_action: bool,
    pub is_turn_end: bool,
}

// @table:protocols object=AiTurnState module=nn_daemon_ai_apps protocol=ai_turn_state dir=encode
const AI_STATE_META_TABLE: &[AiStateMeta] = &[
    AiStateMeta {
        state: AiTurnState::Idle,
        wire: "idle",
        sse_event: "cua.ai.state_changed",
        needs_user_action: false,
        is_turn_end: false,
    },
    AiStateMeta {
        state: AiTurnState::Generating,
        wire: "generating",
        sse_event: "cua.ai.state_changed",
        needs_user_action: false,
        is_turn_end: false,
    },
    AiStateMeta {
        state: AiTurnState::Completed,
        wire: "completed",
        sse_event: "cua.ai.completed",
        needs_user_action: false,
        is_turn_end: true,
    },
    AiStateMeta {
        state: AiTurnState::NeedsChoice,
        wire: "needs_choice",
        sse_event: "cua.ai.needs_choice",
        needs_user_action: true,
        is_turn_end: true,
    },
    AiStateMeta {
        state: AiTurnState::NeedsInput,
        wire: "needs_input",
        sse_event: "cua.ai.needs_input",
        needs_user_action: true,
        is_turn_end: true,
    },
    AiStateMeta {
        state: AiTurnState::NeedsApproval,
        wire: "needs_approval",
        sse_event: "cua.ai.needs_approval",
        needs_user_action: true,
        is_turn_end: true,
    },
    AiStateMeta {
        state: AiTurnState::Error,
        wire: "error",
        sse_event: "cua.ai.error",
        needs_user_action: false,
        is_turn_end: true,
    },
];

fn state_meta(state: AiTurnState) -> &'static AiStateMeta {
    match appsdk_table_engine::find_rule(AI_STATE_META_TABLE, |r| r.state == state) {
        Ok(Some(meta)) => meta,
        Ok(None) | Err(_) => &AI_STATE_META_TABLE[0],
    }
}

impl AiTurnState {
    pub fn as_str(&self) -> &'static str {
        state_meta(*self).wire
    }
}

pub fn event_name_for_state(state: AiTurnState) -> &'static str {
    state_meta(state).sse_event
}

pub fn state_needs_user_action(state: AiTurnState) -> bool {
    state_meta(state).needs_user_action
}

pub fn state_is_turn_end(state: AiTurnState) -> bool {
    state_meta(state).is_turn_end
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct AiTurnTransition {
    from: AiTurnState,
    op: &'static str,
    to: AiTurnState,
}

// @table:transitions object=AiTurnState module=nn_daemon_ai_apps
const AI_TURN_FSM_TABLE: &[AiTurnTransition] = &[
    AiTurnTransition { from: AiTurnState::Idle, op: "observe_idle", to: AiTurnState::Idle },
    AiTurnTransition { from: AiTurnState::Idle, op: "start_turn", to: AiTurnState::Generating },
    AiTurnTransition { from: AiTurnState::Idle, op: "ask_choice", to: AiTurnState::NeedsChoice },
    AiTurnTransition { from: AiTurnState::Idle, op: "ask_input", to: AiTurnState::NeedsInput },
    AiTurnTransition { from: AiTurnState::Idle, op: "ask_approval", to: AiTurnState::NeedsApproval },
    AiTurnTransition { from: AiTurnState::Idle, op: "fail_turn", to: AiTurnState::Error },
    AiTurnTransition { from: AiTurnState::Generating, op: "stream_tick", to: AiTurnState::Generating },
    AiTurnTransition { from: AiTurnState::Generating, op: "complete_turn", to: AiTurnState::Completed },
    AiTurnTransition { from: AiTurnState::Generating, op: "ask_choice", to: AiTurnState::NeedsChoice },
    AiTurnTransition { from: AiTurnState::Generating, op: "ask_input", to: AiTurnState::NeedsInput },
    AiTurnTransition { from: AiTurnState::Generating, op: "ask_approval", to: AiTurnState::NeedsApproval },
    AiTurnTransition { from: AiTurnState::Generating, op: "fail_turn", to: AiTurnState::Error },
    AiTurnTransition { from: AiTurnState::Generating, op: "reset_topic", to: AiTurnState::Idle },
    AiTurnTransition { from: AiTurnState::Completed, op: "observe_completed", to: AiTurnState::Completed },
    AiTurnTransition { from: AiTurnState::Completed, op: "new_topic", to: AiTurnState::Idle },
    AiTurnTransition { from: AiTurnState::Completed, op: "start_turn", to: AiTurnState::Generating },
    AiTurnTransition { from: AiTurnState::Completed, op: "ask_choice", to: AiTurnState::NeedsChoice },
    AiTurnTransition { from: AiTurnState::Completed, op: "ask_input", to: AiTurnState::NeedsInput },
    AiTurnTransition { from: AiTurnState::Completed, op: "ask_approval", to: AiTurnState::NeedsApproval },
    AiTurnTransition { from: AiTurnState::Completed, op: "fail_turn", to: AiTurnState::Error },
    AiTurnTransition { from: AiTurnState::NeedsChoice, op: "await_choice", to: AiTurnState::NeedsChoice },
    AiTurnTransition { from: AiTurnState::NeedsChoice, op: "answer_choice", to: AiTurnState::Generating },
    AiTurnTransition { from: AiTurnState::NeedsChoice, op: "complete_turn", to: AiTurnState::Completed },
    AiTurnTransition { from: AiTurnState::NeedsChoice, op: "new_topic", to: AiTurnState::Idle },
    AiTurnTransition { from: AiTurnState::NeedsChoice, op: "fail_turn", to: AiTurnState::Error },
    AiTurnTransition { from: AiTurnState::NeedsInput, op: "await_input", to: AiTurnState::NeedsInput },
    AiTurnTransition { from: AiTurnState::NeedsInput, op: "answer_input", to: AiTurnState::Generating },
    AiTurnTransition { from: AiTurnState::NeedsInput, op: "complete_turn", to: AiTurnState::Completed },
    AiTurnTransition { from: AiTurnState::NeedsInput, op: "new_topic", to: AiTurnState::Idle },
    AiTurnTransition { from: AiTurnState::NeedsInput, op: "fail_turn", to: AiTurnState::Error },
    AiTurnTransition { from: AiTurnState::NeedsApproval, op: "await_approval", to: AiTurnState::NeedsApproval },
    AiTurnTransition { from: AiTurnState::NeedsApproval, op: "answer_approval", to: AiTurnState::Generating },
    AiTurnTransition { from: AiTurnState::NeedsApproval, op: "complete_turn", to: AiTurnState::Completed },
    AiTurnTransition { from: AiTurnState::NeedsApproval, op: "new_topic", to: AiTurnState::Idle },
    AiTurnTransition { from: AiTurnState::NeedsApproval, op: "fail_turn", to: AiTurnState::Error },
    AiTurnTransition { from: AiTurnState::Error, op: "observe_error", to: AiTurnState::Error },
    AiTurnTransition { from: AiTurnState::Error, op: "recover_topic", to: AiTurnState::Idle },
    AiTurnTransition { from: AiTurnState::Error, op: "retry_turn", to: AiTurnState::Generating },
];

pub fn ai_transition_op(from: AiTurnState, to: AiTurnState) -> Option<&'static str> {
    appsdk_table_engine::find_rule(AI_TURN_FSM_TABLE, |r| r.from == from && r.to == to)
        .ok()
        .flatten()
        .map(|r| r.op)
}

pub fn validate_ai_transition(from: AiTurnState, to: AiTurnState) -> bool {
    ai_transition_op(from, to).is_some()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum AiOpKind {
    NewTopic,
    AskTurn,
    AnswerChoice,
    AttachFolder,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct AiOpSpec {
    wire: &'static str,
    kind: AiOpKind,
}

// @table:protocols object=AiOperation module=nn_daemon_ai_apps protocol=ai_operation dir=dispatch
const AI_OP_DISPATCH_TABLE: &[AiOpSpec] = &[
    AiOpSpec { wire: "ai.new_topic", kind: AiOpKind::NewTopic },
    AiOpSpec { wire: "ai.ask_turn", kind: AiOpKind::AskTurn },
    AiOpSpec { wire: "ai.answer_choice", kind: AiOpKind::AnswerChoice },
    AiOpSpec { wire: "ai.attach_folder", kind: AiOpKind::AttachFolder },
];

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiChoiceOption {
    pub option_id: String,
    pub label: String,
    pub recommended: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub element_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bounds: Option<WindowBounds>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiTurnObservation {
    pub state: AiTurnState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reply_text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub question: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub options: Vec<AiChoiceOption>,
    pub source: String,
    pub has_stop: bool,
    pub has_copy: bool,
    pub has_regenerate: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub composer_text: Option<String>,
    pub reply_changed: bool,
    pub reply_growing: bool,
    pub quiet_ticks: u32,
    pub confidence: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_message: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub composer_element_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub send_element_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stop_element_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub copy_element_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

fn is_interactive_role(role: &str) -> bool {
    matches!(
        role,
        "AXButton"
            | "AXRadioButton"
            | "AXCheckBox"
            | "AXMenuItem"
            | "AXPopUpButton"
            | "AXToggleButton"
            | "AXLink"
            | "AXTab"
    )
}

fn is_input_role(node: &AxNode) -> bool {
    matches!(
        node.role.as_str(),
        "AXTextArea" | "AXTextField" | "AXComboBox" | "AXSearchField"
    )
}

fn is_dialog_role(role: &str) -> bool {
    matches!(role, "AXDialog" | "AXSheet" | "AXAlert" | "AXPopover")
}

fn is_enabled(node: &AxNode) -> bool {
    node.enabled.unwrap_or(true)
}

fn node_visible_label(node: &AxNode) -> String {
    let mut parts = Vec::new();
    for field in [&node.title, &node.description, &node.placeholder] {
        if let Some(s) = field {
            let t = s.trim();
            if !t.is_empty() && !parts.iter().any(|p: &String| p.eq_ignore_ascii_case(t)) {
                parts.push(t.to_string());
            }
        }
    }
    if node.role == "AXStaticText" || is_interactive_role(&node.role) {
        if let Some(v) = &node.value {
            let t = v.trim();
            if !t.is_empty() && !parts.iter().any(|p: &String| p.eq_ignore_ascii_case(t)) {
                parts.push(t.to_string());
            }
        }
    }
    parts.join(" ")
}

fn node_label(node: &AxNode) -> String {
    let mut parts = Vec::new();
    for field in [
        &node.title,
        &node.description,
        &node.placeholder,
        &node.identifier,
    ] {
        if let Some(s) = field {
            let t = s.trim();
            if !t.is_empty() && !parts.iter().any(|p: &String| p.eq_ignore_ascii_case(t)) {
                parts.push(t.to_string());
            }
        }
    }
    if node.role == "AXStaticText" || is_interactive_role(&node.role) {
        if let Some(v) = &node.value {
            let t = v.trim();
            if !t.is_empty() && !parts.iter().any(|p: &String| p.eq_ignore_ascii_case(t)) {
                parts.push(t.to_string());
            }
        }
    }
    parts.join(" ")
}

fn node_display_label(node: &AxNode) -> String {
    for field in [
        &node.title,
        &node.description,
        &node.value,
        &node.placeholder,
        &node.identifier,
    ] {
        if let Some(s) = field {
            let t = s.trim();
            if !t.is_empty() {
                return t.to_string();
            }
        }
    }
    String::new()
}

fn matches_any_keyword(text: &str, keywords: &[&str]) -> bool {
    let lower = text.trim().to_lowercase();
    if lower.is_empty() {
        return false;
    }
    keywords.iter().any(|kw| {
        let k = kw.to_lowercase();
        lower == k || lower.contains(&k)
    })
}

fn contains_keyword_with_word_boundary(text: &str, keyword: &str) -> bool {
    let lower = text.trim().to_lowercase();
    let k = keyword.trim().to_lowercase();
    if lower.is_empty() || k.is_empty() {
        return false;
    }
    if lower == k {
        return true;
    }
    if !k.is_ascii() {
        return lower.contains(&k);
    }
    let is_word = |b: u8| b.is_ascii_alphanumeric() || b == b'_';
    let hay = lower.as_bytes();
    let needle = k.as_bytes();
    let mut offset = 0usize;
    while let Some(pos) = lower[offset..].find(&k) {
        let abs = offset + pos;
        let before_ok = abs == 0 || !is_word(hay[abs - 1]);
        let after_idx = abs + needle.len();
        let after_ok = after_idx >= hay.len() || !is_word(hay[after_idx]);
        if before_ok && after_ok {
            return true;
        }
        offset = abs + 1;
        if offset >= hay.len() {
            break;
        }
    }
    false
}

fn is_stop_button_match(text: &str, spec: &AiAppSpec) -> bool {
    let lower = text.trim().to_lowercase();
    if lower.is_empty() {
        return false;
    }
    if lower.contains("stop listening")
        || lower.contains("cancel upload")
        || lower.contains("tab_stop")
    {
        return false;
    }
    spec.stop_keywords
        .iter()
        .any(|kw| contains_keyword_with_word_boundary(&lower, kw))
}

fn is_recommended_label(text: &str) -> bool {
    let lower = text.to_lowercase();
    lower.contains("recommended")
        || lower.contains("(推荐)")
        || lower.contains("（推荐）")
        || lower.contains("【推荐】")
        || lower.contains("推荐")
}

fn strip_recommended_marker(text: &str) -> String {
    let mut out = text.trim().to_string();
    for marker in [
        "(Recommended)",
        "(recommended)",
        "[Recommended]",
        "[recommended]",
        "（推荐）",
        "(推荐)",
        "【推荐】",
    ] {
        out = out.replace(marker, "");
    }
    out.trim().to_string()
}

fn has_numbered_choice_prefix(text: &str) -> Option<(String, String)> {
    let t = text.trim();
    if t.len() < 2 {
        return None;
    }
    for prefix in ["①", "②", "③", "④", "⑤", "⑥"] {
        if let Some(rest) = t.strip_prefix(prefix) {
            let idx = match prefix {
                "①" => "1",
                "②" => "2",
                "③" => "3",
                "④" => "4",
                "⑤" => "5",
                _ => "6",
            };
            return Some((format!("opt_{idx}"), rest.trim().to_string()));
        }
    }
    for prefix in ["选项1", "选项2", "选项3", "选项4", "选项 1", "选项 2", "选项 3", "选项 4"] {
        if let Some(rest) = t.strip_prefix(prefix) {
            let trimmed = rest.trim_start_matches([':', '：', '.', '、', ' ']).trim();
            if !trimmed.is_empty() {
                let digit: String = prefix.chars().filter(|c| c.is_ascii_digit()).collect();
                return Some((format!("opt_{digit}"), trimmed.to_string()));
            }
        }
    }
    let lower = t.to_lowercase();
    if let Some(rest) = lower.strip_prefix("option ") {
        let mut chars = rest.chars();
        if let Some(d) = chars.next() {
            if d.is_ascii_digit() {
                let skip = "option ".len() + d.len_utf8();
                let tail = t[skip..].trim_start_matches([':', '.', '-', ' ']).trim();
                if !tail.is_empty() {
                    return Some((format!("opt_{d}"), tail.to_string()));
                }
            }
        }
    }
    let bytes = t.as_bytes();
    if bytes.len() >= 3 && (bytes[0] == b'(' || t.starts_with('（')) {
        let open_len = if t.starts_with('（') { '（'.len_utf8() } else { 1 };
        let after_open = &t[open_len..];
        let mut chars = after_open.chars();
        if let Some(ch) = chars.next() {
            if ch.is_ascii_digit() || matches!(ch, 'A'..='F' | 'a'..='f') {
                let rest = chars.as_str();
                if let Some(body) = rest
                    .strip_prefix(')')
                    .or_else(|| rest.strip_prefix('）'))
                {
                    let clean = body.trim();
                    if !clean.is_empty() {
                        return Some((format!("opt_{}", ch.to_ascii_lowercase()), clean.to_string()));
                    }
                }
            }
        }
    }
    let mut chars = t.chars();
    let first = chars.next()?;
    let sep = chars.next()?;
    if (first.is_ascii_digit() || matches!(first, 'A'..='F' | 'a'..='f'))
        && matches!(sep, '.' | ')' | '、' | ':' | '：')
    {
        let body = chars.as_str().trim();
        if !body.is_empty() && !(first.is_ascii_digit() && sep == '.' && body.starts_with(|c: char| c.is_ascii_digit())) {
            return Some((format!("opt_{}", first.to_ascii_lowercase()), body.to_string()));
        }
    }
    None
}

fn is_approval_affirmative(label: &str) -> bool {
    let lower = label.to_lowercase();
    [
        "proceed", "allow once", "always allow", "allow", "approve", "accept",
        "run command", "confirm", "允许一次", "始终允许", "继续执行", "批准", "允许", "同意",
    ]
    .iter()
    .any(|kw| lower == *kw || lower.contains(kw))
}

fn is_approval_negative(label: &str) -> bool {
    let lower = label.to_lowercase();
    [
        "deny", "reject", "decline", "don't allow", "do not allow", "block", "refuse",
        "拒绝", "不同意", "不允许", "阻止",
    ]
    .iter()
    .any(|kw| lower == *kw || lower.contains(kw))
}

fn is_approval_strong_single(label: &str) -> bool {
    let lower = label.to_lowercase();
    [
        "proceed", "allow once", "always allow", "approve", "run command",
        "允许一次", "始终允许", "继续执行", "批准",
    ]
    .iter()
    .any(|kw| lower == *kw || lower.contains(kw))
}

fn has_question_cue(text: &str, spec: &AiAppSpec) -> bool {
    let t = text.trim();
    if t.is_empty() {
        return false;
    }
    t.contains('?') || t.contains('？') || matches_any_keyword(t, spec.choice_keywords)
}

fn find_composer<'a>(nodes: &'a [AxNode], spec: &AiAppSpec) -> Option<&'a AxNode> {
    let mut best: Option<(&AxNode, i32, f64)> = None;
    for node in nodes {
        if !is_input_role(node) || !is_enabled(node) {
            continue;
        }
        let label = node_label(node);
        let lower = label.to_lowercase();
        let mut score = 0i32;
        if node.role == "AXTextArea" {
            score += 3;
        }
        if node.editable == Some(true) {
            score += 2;
        }
        if node.role == "AXSearchField" || lower.contains("search") || lower.contains("搜索") {
            score -= 4;
        }
        if matches_any_keyword(&lower, spec.composer_keywords) {
            score += 4;
        }
        let y = node.bounds.map(|b| b.y).unwrap_or(0.0);
        let replace = match best {
            None => true,
            Some((_, bs, by)) => score > bs || (score == bs && y > by),
        };
        if replace {
            best = Some((node, score, y));
        }
    }
    best.map(|(n, _, _)| n)
}

fn normalize_ws_lower(s: &str) -> String {
    s.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}

fn normalize_placeholder_cmp(s: &str) -> String {
    normalize_ws_lower(s)
        .replace(" / ", "/")
        .replace(" /", "/")
        .replace("/ ", "/")
}

fn extract_composer_text(node: Option<&AxNode>, spec: &AiAppSpec) -> Option<String> {
    let n = node?;
    let raw = n.value.as_deref()?.trim();
    if raw.is_empty() {
        return None;
    }
    let norm = normalize_placeholder_cmp(raw);
    if let Some(ph) = n.placeholder.as_deref() {
        let ph_norm = normalize_placeholder_cmp(ph);
        if !ph_norm.is_empty() && norm == ph_norm {
            return None;
        }
    }
    if spec.composer_placeholders.iter().any(|ph| {
        let ph_norm = normalize_placeholder_cmp(ph);
        norm == ph_norm || (norm.starts_with(&ph_norm) && norm.contains("使用技能"))
    }) {
        return None;
    }
    Some(raw.to_string())
}

fn is_ancestor_of(nodes: &[AxNode], ancestor_id: &str, child_parent_id: Option<&str>) -> bool {
    let mut current = child_parent_id;
    let mut hops = 0usize;
    while let Some(pid) = current {
        if pid == ancestor_id {
            return true;
        }
        hops += 1;
        if hops > 32 {
            break;
        }
        current = nodes
            .iter()
            .find(|n| n.element_id == pid)
            .and_then(|n| n.parent_id.as_deref());
    }
    false
}

fn find_nearest_question_text(
    nodes: &[AxNode],
    anchor_parent: Option<&str>,
    anchor_bounds: Option<WindowBounds>,
    option_labels: &[String],
) -> Option<String> {
    let mut same_container: Vec<(f64, String)> = Vec::new();
    let mut above_anchor: Vec<(f64, String)> = Vec::new();
    let top_y = anchor_bounds.map(|b| b.y).unwrap_or(f64::INFINITY);

    for node in nodes {
        if !matches!(node.role.as_str(), "AXStaticText" | "AXHeading" | "AXDialog" | "AXSheet") {
            continue;
        }
        let text = node_display_label(node);
        let t = text.trim();
        if t.len() < 3 || option_labels.iter().any(|o| o.eq_ignore_ascii_case(t)) {
            continue;
        }
        let y = node.bounds.map(|b| b.y).unwrap_or(0.0);
        if let Some(ap) = anchor_parent {
            if node.parent_id.as_deref() == Some(ap) || is_ancestor_of(nodes, ap, node.parent_id.as_deref()) {
                if node.bounds.is_none() || y <= top_y + 4.0 {
                    same_container.push((y, t.to_string()));
                }
            }
        }
        if node.bounds.is_some() && y < top_y && (top_y - y) <= 260.0 {
            above_anchor.push((y, t.to_string()));
        }
    }

    if !same_container.is_empty() {
        same_container.sort_by(|a, b| a.0.total_cmp(&b.0));
        if let Some((_, q)) = same_container.iter().rev().find(|(_, s)| s.contains('?') || s.contains('？')) {
            return Some(q.clone());
        }
        return same_container.first().map(|(_, s)| s.clone());
    }
    if !above_anchor.is_empty() {
        above_anchor.sort_by(|a, b| a.0.total_cmp(&b.0));
        if let Some((_, q)) = above_anchor.iter().rev().find(|(_, s)| s.contains('?') || s.contains('？')) {
            return Some(q.clone());
        }
        return above_anchor.last().map(|(_, s)| s.clone());
    }
    None
}

fn detect_approval_ax(
    nodes: &[AxNode],
    spec: &AiAppSpec,
) -> Option<(String, Vec<AiChoiceOption>)> {
    let mut approval_btns: Vec<&AxNode> = Vec::new();
    let mut has_aff = false;
    let mut has_neg = false;
    let mut has_strong = false;

    for node in nodes {
        if node.role != "AXButton" || !is_enabled(node) {
            continue;
        }
        let lbl = node_display_label(node);
        if lbl.is_empty() {
            continue;
        }
        let aff = is_approval_affirmative(&lbl);
        let neg = is_approval_negative(&lbl);
        let kw = matches_any_keyword(&lbl, spec.approval_keywords);
        if aff || neg || kw {
            if aff {
                has_aff = true;
            }
            if neg {
                has_neg = true;
            }
            if is_approval_strong_single(&lbl) {
                has_strong = true;
            }
            approval_btns.push(node);
        }
    }

    if approval_btns.is_empty() {
        return None;
    }

    let in_dialog = approval_btns.iter().any(|b| {
        nodes.iter().any(|p| {
            is_dialog_role(&p.role) && is_ancestor_of(nodes, &p.element_id, b.parent_id.as_deref())
        })
    });
    let triggered = (has_aff && has_neg) || (has_strong && (in_dialog || approval_btns.len() >= 2)) || has_strong;
    if !triggered {
        return None;
    }

    let first = approval_btns[0];
    let labels: Vec<String> = approval_btns.iter().map(|n| node_display_label(n)).collect();
    let question = find_nearest_question_text(
        nodes,
        first.parent_id.as_deref(),
        first.bounds,
        &labels,
    )
    .unwrap_or_else(|| "Approval required".to_string());

    let mut options = Vec::new();
    for (idx, btn) in approval_btns.iter().enumerate() {
        let raw_label = node_display_label(btn);
        let recommended = is_recommended_label(&raw_label);
        let clean_label = strip_recommended_marker(&raw_label);
        options.push(AiChoiceOption {
            option_id: format!("approval_{}", idx + 1),
            label: clean_label,
            recommended,
            element_id: Some(btn.element_id.clone()),
            bounds: btn.bounds,
        });
    }
    Some((question, options))
}

fn detect_choice_ax(
    nodes: &[AxNode],
    spec: &AiAppSpec,
    has_stop: bool,
) -> Option<(String, Vec<AiChoiceOption>)> {
    let radios: Vec<&AxNode> = nodes
        .iter()
        .filter(|n| n.role == "AXRadioButton" && is_enabled(n))
        .collect();
    if radios.len() >= 2 {
        let labels: Vec<String> = radios.iter().map(|n| node_display_label(n)).collect();
        let question = find_nearest_question_text(
            nodes,
            radios[0].parent_id.as_deref(),
            radios[0].bounds,
            &labels,
        )
        .unwrap_or_else(|| "Select an option".to_string());
        let options = radios
            .iter()
            .enumerate()
            .map(|(idx, n)| {
                let raw = node_display_label(n);
                let recommended = is_recommended_label(&raw);
                let (opt_id, clean) = match has_numbered_choice_prefix(&raw) {
                    Some((id, rest)) => (id, strip_recommended_marker(&rest)),
                    None => (format!("opt_{}", idx + 1), strip_recommended_marker(&raw)),
                };
                AiChoiceOption {
                    option_id: opt_id,
                    label: clean,
                    recommended,
                    element_id: Some(n.element_id.clone()),
                    bounds: n.bounds,
                }
            })
            .collect();
        return Some((question, options));
    }

    let mut numbered_buttons: Vec<(&AxNode, String, String)> = Vec::new();
    for node in nodes {
        if node.role != "AXButton" || !is_enabled(node) {
            continue;
        }
        let raw = node_display_label(node);
        if let Some((opt_id, rest)) = has_numbered_choice_prefix(&raw) {
            numbered_buttons.push((node, opt_id, rest));
        }
    }
    if numbered_buttons.len() >= 2 {
        let labels: Vec<String> = numbered_buttons.iter().map(|(n, _, _)| node_display_label(n)).collect();
        let first = numbered_buttons[0].0;
        let question = find_nearest_question_text(nodes, first.parent_id.as_deref(), first.bounds, &labels)
            .unwrap_or_else(|| "Select an option".to_string());
        let options = numbered_buttons
            .into_iter()
            .map(|(n, opt_id, rest)| {
                let recommended = is_recommended_label(&rest);
                AiChoiceOption {
                    option_id: opt_id,
                    label: strip_recommended_marker(&rest),
                    recommended,
                    element_id: Some(n.element_id.clone()),
                    bounds: n.bounds,
                }
            })
            .collect();
        return Some((question, options));
    }

    if !has_stop {
        let mut choice_texts: Vec<(&AxNode, String, String)> = Vec::new();
        let mut saw_question_header: Option<String> = None;
        for node in nodes {
            if node.role != "AXStaticText" {
                continue;
            }
            let text = node_display_label(node);
            if has_question_cue(&text, spec) && has_numbered_choice_prefix(&text).is_none() {
                saw_question_header = Some(text.clone());
            } else if let Some((opt_id, rest)) = has_numbered_choice_prefix(&text) {
                choice_texts.push((node, opt_id, rest));
            }
        }
        let has_recommended = choice_texts.iter().any(|(_, _, rest)| is_recommended_label(rest));
        let explicit_choice_cue = saw_question_header
            .as_deref()
            .map(|q| matches_any_keyword(q, spec.choice_keywords))
            .unwrap_or(false);
        if choice_texts.len() >= 2 && (explicit_choice_cue || has_recommended) {
            let question = saw_question_header.unwrap_or_else(|| "Select an option".to_string());
            let options = choice_texts
                .into_iter()
                .map(|(n, opt_id, rest)| {
                    let recommended = is_recommended_label(&rest);
                    AiChoiceOption {
                        option_id: opt_id,
                        label: strip_recommended_marker(&rest),
                        recommended,
                        element_id: Some(n.element_id.clone()),
                        bounds: n.bounds,
                    }
                })
                .collect();
            return Some((question, options));
        }
    }

    None
}

fn detect_input_ax(
    nodes: &[AxNode],
    composer_id: Option<&str>,
    spec: &AiAppSpec,
    has_stop: bool,
) -> Option<String> {
    for node in nodes {
        if is_dialog_role(&node.role) {
            let has_input = nodes.iter().any(|child| {
                is_input_role(child)
                    && is_enabled(child)
                    && child.element_id != composer_id.unwrap_or("")
                    && is_ancestor_of(nodes, &node.element_id, child.parent_id.as_deref())
            });
            if has_input {
                let prompt = nodes
                    .iter()
                    .find(|child| {
                        child.role == "AXStaticText"
                            && is_ancestor_of(nodes, &node.element_id, child.parent_id.as_deref())
                            && !node_display_label(child).is_empty()
                    })
                    .map(node_display_label)
                    .or_else(|| {
                        let lbl = node_display_label(node);
                        if lbl.is_empty() { None } else { Some(lbl) }
                    })
                    .unwrap_or_else(|| "Input required".to_string());
                return Some(prompt);
            }
        }
    }
    if !has_stop {
        for node in nodes.iter().rev() {
            if node.role != "AXStaticText" {
                continue;
            }
            let text = node_display_label(node);
            if matches_any_keyword(&text, spec.input_keywords)
                && (text.contains('?') || text.contains('？') || text.contains(':') || text.contains('：'))
            {
                return Some(text);
            }
        }
    }
    None
}

fn detect_error_ax(nodes: &[AxNode], spec: &AiAppSpec) -> Option<String> {
    for node in nodes {
        let text = node_display_label(node);
        if text.is_empty() {
            continue;
        }
        if node.role == "AXAlert" && !text.is_empty() {
            return Some(text);
        }
        if matches!(node.role.as_str(), "AXStaticText" | "AXHeading" | "AXGroup")
            && matches_any_keyword(&text, spec.error_keywords)
            && text.len() <= 400
        {
            return Some(text);
        }
    }
    None
}

fn detect_approval_ocr(ocr: &OcrResult, spec: &AiAppSpec) -> Option<(String, Vec<AiChoiceOption>)> {
    let mut matched = Vec::new();
    let mut has_aff = false;
    let mut has_neg = false;
    let mut min_y = f64::INFINITY;
    for b in &ocr.boxes {
        let t = b.text.trim();
        if t.is_empty() {
            continue;
        }
        let aff = is_approval_affirmative(t);
        let neg = is_approval_negative(t);
        let kw = matches_any_keyword(t, spec.approval_keywords);
        if (aff || neg || kw) && t.chars().count() <= 32 {
            if aff {
                has_aff = true;
            }
            if neg {
                has_neg = true;
            }
            if b.bounds.y < min_y {
                min_y = b.bounds.y;
            }
            matched.push(b);
        }
    }
    if !(has_aff && has_neg) || matched.len() < 2 {
        return None;
    }
    let question = ocr
        .boxes
        .iter()
        .filter(|b| b.bounds.y < min_y && (min_y - b.bounds.y) <= 220.0)
        .max_by(|a, b| a.bounds.y.total_cmp(&b.bounds.y))
        .map(|b| b.text.trim().to_string())
        .unwrap_or_else(|| "Approval required".to_string());
    let options = matched
        .into_iter()
        .enumerate()
        .map(|(i, b)| {
            let recommended = is_recommended_label(&b.text);
            AiChoiceOption {
                option_id: format!("approval_{}", i + 1),
                label: strip_recommended_marker(&b.text),
                recommended,
                element_id: None,
                bounds: Some(b.bounds),
            }
        })
        .collect();
    Some((question, options))
}

fn detect_choice_ocr(
    ocr: &OcrResult,
    spec: &AiAppSpec,
    has_stop: bool,
) -> Option<(String, Vec<AiChoiceOption>)> {
    let mut sorted: Vec<_> = ocr.boxes.iter().filter(|b| !b.text.trim().is_empty()).collect();
    sorted.sort_by(|a, b| a.bounds.y.total_cmp(&b.bounds.y).then_with(|| a.bounds.x.total_cmp(&b.bounds.x)));

    let mut question: Option<String> = None;
    let mut options: Vec<AiChoiceOption> = Vec::new();
    let mut has_recommended = false;
    let mut explicit_cue = false;

    for b in sorted {
        let t = b.text.trim();
        if let Some((opt_id, rest)) = has_numbered_choice_prefix(t) {
            let rec = is_recommended_label(&rest);
            if rec {
                has_recommended = true;
            }
            options.push(AiChoiceOption {
                option_id: opt_id,
                label: strip_recommended_marker(&rest),
                recommended: rec,
                element_id: None,
                bounds: Some(b.bounds),
            });
        } else if options.is_empty() && has_question_cue(t, spec) {
            if matches_any_keyword(t, spec.choice_keywords) {
                explicit_cue = true;
            }
            question = Some(t.to_string());
        }
    }

    let has_q = question.is_some();
    if options.len() >= 2 && (explicit_cue || has_recommended || (!has_stop && has_q)) {
        return Some((
            question.unwrap_or_else(|| "Select an option".to_string()),
            options,
        ));
    }
    None
}

fn detect_error_ocr(ocr: &OcrResult, spec: &AiAppSpec) -> Option<String> {
    ocr.boxes
        .iter()
        .find(|b| matches_any_keyword(&b.text, spec.error_keywords))
        .map(|b| b.text.trim().to_string())
}

fn extract_reply_text_ax(
    nodes: &[AxNode],
    composer_id: Option<&str>,
    spec: &AiAppSpec,
) -> Option<String> {
    let min_x = nodes
        .iter()
        .filter_map(|n| n.bounds.map(|b| b.x))
        .fold(f64::INFINITY, f64::min);
    let sidebar_right_edge = composer_id
        .and_then(|cid| nodes.iter().find(|n| n.element_id == cid))
        .and_then(|c| c.bounds)
        .filter(|cb| min_x.is_finite() && cb.width >= 200.0 && cb.x > min_x + 150.0)
        .map(|cb| cb.x - 8.0);

    let mut blocks: Vec<(f64, String)> = Vec::new();
    for node in nodes {
        if Some(node.element_id.as_str()) == composer_id {
            continue;
        }
        if is_input_role(node) || is_interactive_role(&node.role) {
            continue;
        }
        if let (Some(edge), Some(nb)) = (sidebar_right_edge, node.bounds) {
            if nb.width > 0.0 && nb.x + nb.width <= edge {
                continue;
            }
        }
        if !matches!(node.role.as_str(), "AXStaticText" | "AXWebArea") {
            continue;
        }
        let text = if node.role == "AXStaticText" {
            node.value
                .as_deref()
                .or(node.title.as_deref())
                .unwrap_or("")
                .trim()
        } else {
            continue;
        };
        if text.is_empty() {
            continue;
        }
        if matches_any_keyword(text, spec.stop_keywords)
            || matches_any_keyword(text, spec.copy_keywords)
            || matches_any_keyword(text, spec.regenerate_keywords)
            || matches_any_keyword(text, spec.new_topic_keywords)
            || matches_any_keyword(text, spec.composer_keywords)
        {
            if text.chars().count() <= 16 {
                continue;
            }
        }
        let y = node.bounds.map(|b| b.y).unwrap_or(blocks.len() as f64);
        blocks.push((y, text.to_string()));
    }
    if blocks.is_empty() {
        return None;
    }
    blocks.sort_by(|a, b| a.0.total_cmp(&b.0));
    let joined = blocks
        .into_iter()
        .map(|(_, s)| s)
        .collect::<Vec<_>>()
        .join("\n");
    let trimmed = joined.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

fn extract_reply_text_ocr(ocr: &OcrResult, spec: &AiAppSpec) -> Option<String> {
    let mut boxes: Vec<_> = ocr
        .boxes
        .iter()
        .filter(|b| {
            let t = b.text.trim();
            if t.is_empty() {
                return false;
            }
            if t.chars().count() <= 12
                && (matches_any_keyword(t, spec.stop_keywords)
                    || matches_any_keyword(t, spec.copy_keywords)
                    || matches_any_keyword(t, spec.regenerate_keywords)
                    || matches_any_keyword(t, spec.new_topic_keywords))
            {
                return false;
            }
            true
        })
        .collect();
    if boxes.is_empty() {
        return None;
    }
    boxes.sort_by(|a, b| a.bounds.y.total_cmp(&b.bounds.y).then_with(|| a.bounds.x.total_cmp(&b.bounds.x)));
    let joined = boxes
        .into_iter()
        .map(|b| b.text.trim())
        .collect::<Vec<_>>()
        .join("\n");
    if joined.is_empty() { None } else { Some(joined) }
}

fn is_action_affordance_button(node: &AxNode, visible: &str) -> bool {
    if let Some(ident) = node.identifier.as_deref() {
        if ident.to_lowercase().starts_with("zero_state_suggestion") {
            return false;
        }
    }
    visible.trim().chars().count() <= 24
}

/// Pure zero-I/O 7-state AI Desktop App perception classifier.
pub fn classify_ai_turn_state(
    ax: &AxTreeResult,
    ocr: Option<&OcrResult>,
    prev_reply: Option<&str>,
    quiet_ticks: u32,
    spec: &AiAppSpec,
) -> AiTurnObservation {
    let nodes = &ax.nodes;
    let composer = find_composer(nodes, spec);
    let composer_id = composer.map(|n| n.element_id.clone());
    let composer_text = extract_composer_text(composer, spec);

    let mut stop_element_id: Option<String> = None;
    let mut copy_element_id: Option<String> = None;
    let mut copy_best_y: f64 = f64::NEG_INFINITY;
    let mut send_element_id: Option<String> = None;
    let mut has_regenerate = false;
    let mut has_streaming_status = false;

    for node in nodes {
        let visible = node_visible_label(node);
        let label = node_label(node);
        if is_interactive_role(&node.role) && is_enabled(node) {
            if is_action_affordance_button(node, &visible) {
                if stop_element_id.is_none() && is_stop_button_match(&visible, spec) {
                    stop_element_id = Some(node.element_id.clone());
                }
                if spec
                    .copy_keywords
                    .iter()
                    .any(|kw| contains_keyword_with_word_boundary(&visible, kw))
                {
                    let node_y = node.bounds.as_ref().map(|b| b.y).unwrap_or(f64::INFINITY);
                    if node_y >= copy_best_y {
                        copy_best_y = node_y;
                        copy_element_id = Some(node.element_id.clone());
                    }
                }
                if !has_regenerate
                    && spec
                        .regenerate_keywords
                        .iter()
                        .any(|kw| contains_keyword_with_word_boundary(&visible, kw))
                {
                    has_regenerate = true;
                }
            }
            if send_element_id.is_none() && matches_any_keyword(&visible, spec.send_keywords) {
                send_element_id = Some(node.element_id.clone());
            }
        } else if node.role == "AXStaticText" && matches_any_keyword(&label, spec.generating_status_keywords) {
            has_streaming_status = true;
        }
    }

    let ocr_has_stop = ocr
        .map(|o| {
            o.boxes.iter().any(|b| {
                b.text.chars().count() <= 20 && is_stop_button_match(&b.text, spec)
            })
        })
        .unwrap_or(false);
    let ocr_has_copy = ocr
        .map(|o| {
            o.boxes.iter().any(|b| {
                b.text.chars().count() <= 16 && matches_any_keyword(&b.text, spec.copy_keywords)
            })
        })
        .unwrap_or(false);

    let has_stop = stop_element_id.is_some() || ocr_has_stop;
    let has_copy = copy_element_id.is_some() || ocr_has_copy;

    let ax_reply = extract_reply_text_ax(nodes, composer_id.as_deref(), spec);
    let (reply_text, mut source) = match (ax_reply, ocr.and_then(|o| extract_reply_text_ocr(o, spec))) {
        (Some(a), Some(_)) => (Some(a), "ax+ocr".to_string()),
        (Some(a), None) => (Some(a), "ax".to_string()),
        (None, Some(o)) => (Some(o), "ocr".to_string()),
        (None, None) => (None, if ocr.is_some() { "ax+ocr".to_string() } else { "ax".to_string() }),
    };

    let base = prev_reply.map(str::trim).unwrap_or("");
    let cur = reply_text.as_deref().map(str::trim).unwrap_or("");
    let reply_changed = !cur.is_empty() && cur != base;
    let reply_growing = !base.is_empty() && !cur.is_empty() && cur.len() > base.len() && cur.starts_with(base);

    let make_obs = |state: AiTurnState,
                    question: Option<String>,
                    options: Vec<AiChoiceOption>,
                    error_message: Option<String>,
                    confidence: f64,
                    reason: String,
                    obs_source: String| AiTurnObservation {
        state,
        reply_text: reply_text.clone(),
        question,
        options,
        source: obs_source,
        has_stop,
        has_copy,
        has_regenerate,
        composer_text: composer_text.clone(),
        reply_changed,
        reply_growing,
        quiet_ticks,
        confidence,
        error_message,
        composer_element_id: composer_id.clone(),
        send_element_id: send_element_id.clone(),
        stop_element_id: stop_element_id.clone(),
        copy_element_id: copy_element_id.clone(),
        reason: Some(reason),
    };

    if let Some((q, opts)) = detect_approval_ax(nodes, spec) {
        return make_obs(
            AiTurnState::NeedsApproval,
            Some(q),
            opts,
            None,
            0.95,
            "approval_controls_detected_in_ax".to_string(),
            "ax".to_string(),
        );
    }
    if let Some(o) = ocr {
        if let Some((q, opts)) = detect_approval_ocr(o, spec) {
            return make_obs(
                AiTurnState::NeedsApproval,
                Some(q),
                opts,
                None,
                0.85,
                "approval_controls_detected_in_ocr".to_string(),
                "ocr".to_string(),
            );
        }
    }

    if let Some((q, opts)) = detect_choice_ax(nodes, spec, has_stop) {
        return make_obs(
            AiTurnState::NeedsChoice,
            Some(q),
            opts,
            None,
            0.92,
            "choice_options_detected_in_ax".to_string(),
            "ax".to_string(),
        );
    }
    if let Some(o) = ocr {
        if let Some((q, opts)) = detect_choice_ocr(o, spec, has_stop) {
            return make_obs(
                AiTurnState::NeedsChoice,
                Some(q),
                opts,
                None,
                0.84,
                "choice_cards_detected_in_ocr".to_string(),
                "ocr".to_string(),
            );
        }
    }

    if let Some(q) = detect_input_ax(nodes, composer_id.as_deref(), spec, has_stop) {
        return make_obs(
            AiTurnState::NeedsInput,
            Some(q),
            Vec::new(),
            None,
            0.88,
            "input_prompt_detected_in_ax".to_string(),
            "ax".to_string(),
        );
    }

    if has_stop || reply_growing || (has_streaming_status && !has_copy && !has_regenerate) {
        let mut reasons = Vec::new();
        if has_stop {
            reasons.push("active_stop_control");
        }
        if reply_growing {
            reasons.push("reply_growing");
        }
        if has_streaming_status {
            reasons.push("streaming_status");
        }
        return make_obs(
            AiTurnState::Generating,
            None,
            Vec::new(),
            None,
            0.95,
            reasons.join("+"),
            source,
        );
    }

    if let Some(err_msg) = detect_error_ax(nodes, spec) {
        return make_obs(
            AiTurnState::Error,
            None,
            Vec::new(),
            Some(err_msg),
            0.90,
            "error_indicator_detected_in_ax".to_string(),
            "ax".to_string(),
        );
    }
    if let Some(o) = ocr {
        if let Some(err_msg) = detect_error_ocr(o, spec) {
            return make_obs(
                AiTurnState::Error,
                None,
                Vec::new(),
                Some(err_msg),
                0.82,
                "error_indicator_detected_in_ocr".to_string(),
                "ocr".to_string(),
            );
        }
    }

    if !has_stop && quiet_ticks >= MIN_QUIET_TICKS_FOR_COMPLETION && reply_changed {
        let boosted = has_copy || has_regenerate;
        let confidence = if boosted { 0.96 } else { 0.80 };
        let reason = if boosted {
            "3_signal_gate_passed(no_stop+quiescent+changed)+copy_or_regen_boost"
        } else {
            "3_signal_gate_passed(no_stop+quiescent+changed)"
        };
        if source.is_empty() {
            source = "ax".to_string();
        }
        return make_obs(
            AiTurnState::Completed,
            None,
            Vec::new(),
            None,
            confidence,
            reason.to_string(),
            source,
        );
    }

    if reply_changed && quiet_ticks < MIN_QUIET_TICKS_FOR_COMPLETION {
        return make_obs(
            AiTurnState::Generating,
            None,
            Vec::new(),
            None,
            0.70,
            format!("awaiting_quiescence({quiet_ticks}/{MIN_QUIET_TICKS_FOR_COMPLETION})"),
            source,
        );
    }

    make_obs(
        AiTurnState::Idle,
        None,
        Vec::new(),
        None,
        0.75,
        "no_active_turn_signals".to_string(),
        source,
    )
}

#[derive(Debug, Clone, Default)]
pub struct AntigravityEnv {
    pub ls_address: Option<String>,
    pub csrf_token: Option<String>,
    pub project_id: Option<String>,
}

impl AntigravityEnv {
    pub fn from_process_env() -> Self {
        Self {
            ls_address: std::env::var("ANTIGRAVITY_LS_ADDRESS").ok().filter(|s| !s.trim().is_empty()),
            csrf_token: std::env::var("ANTIGRAVITY_CSRF_TOKEN").ok().filter(|s| !s.trim().is_empty()),
            project_id: std::env::var("ANTIGRAVITY_PROJECT_ID").ok().filter(|s| !s.trim().is_empty()),
        }
    }

    pub fn is_native_available(&self) -> bool {
        self.ls_address.is_some() && self.csrf_token.is_some()
    }
}

fn parse_loopback_addr(raw: &str) -> Result<(String, Vec<SocketAddr>), CuaError> {
    let trimmed = raw
        .trim()
        .strip_prefix("http://")
        .unwrap_or_else(|| raw.trim())
        .trim_end_matches('/');
    if trimmed.contains('/') || trimmed.contains('?') || trimmed.contains('@') {
        return Err(CuaError::invalid(format!(
            "ANTIGRAVITY_LS_ADDRESS `{raw}` must be host:port"
        )));
    }
    let addrs: Vec<SocketAddr> = trimmed
        .to_socket_addrs()
        .map_err(|e| CuaError::invalid(format!("Invalid ANTIGRAVITY_LS_ADDRESS `{raw}`: {e}")))?
        .collect();
    let mut loopback: Vec<SocketAddr> = addrs
        .into_iter()
        .filter(|a| match a.ip() {
            IpAddr::V4(v4) => v4 == Ipv4Addr::LOCALHOST,
            IpAddr::V6(v6) => v6 == Ipv6Addr::LOCALHOST,
        })
        .collect();
    if loopback.is_empty() {
        return Err(CuaError::new(
            CuaErrorCode::PermissionDenied,
            format!("ANTIGRAVITY_LS_ADDRESS `{raw}` rejected: loopback only"),
        ));
    }
    // Prefer IPv4 loopback first (Antigravity language_server binds 127.0.0.1 only on macOS).
    loopback.sort_by_key(|a| if a.is_ipv4() { 0u8 } else { 1u8 });
    Ok((trimmed.to_string(), loopback))
}

fn connect_loopback_stream(addrs: &[SocketAddr], timeout: Duration) -> std::io::Result<TcpStream> {
    let mut last_err: Option<std::io::Error> = None;
    for (idx, addr) in addrs.iter().enumerate() {
        let per_addr_timeout = if idx + 1 < addrs.len() {
            timeout.min(Duration::from_secs(2))
        } else {
            timeout
        };
        match TcpStream::connect_timeout(addr, per_addr_timeout) {
            Ok(stream) => return Ok(stream),
            Err(e) => last_err = Some(e),
        }
    }
    Err(last_err.unwrap_or_else(|| {
        std::io::Error::new(std::io::ErrorKind::AddrNotAvailable, "no loopback address")
    }))
}

fn decode_chunked_body(raw: &[u8]) -> Result<Vec<u8>, CuaError> {
    let mut out = Vec::new();
    let mut pos = 0usize;
    loop {
        let Some(rel_end) = raw[pos..].windows(2).position(|w| w == b"\r\n") else {
            return Err(CuaError::new(
                CuaErrorCode::InternalError,
                "Malformed chunked HTTP response: missing size CRLF",
            ));
        };
        let size_line = String::from_utf8_lossy(&raw[pos..pos + rel_end]);
        let size_hex = size_line.split(';').next().unwrap_or("").trim();
        let chunk_len = usize::from_str_radix(size_hex, 16).map_err(|e| {
            CuaError::new(
                CuaErrorCode::InternalError,
                format!("Malformed chunked HTTP size `{size_hex}`: {e}"),
            )
        })?;
        pos += rel_end + 2;
        if chunk_len == 0 {
            break;
        }
        if pos + chunk_len > raw.len() {
            return Err(CuaError::new(
                CuaErrorCode::InternalError,
                "Malformed chunked HTTP response: truncated chunk body",
            ));
        }
        out.extend_from_slice(&raw[pos..pos + chunk_len]);
        pos += chunk_len;
        if raw.get(pos..pos + 2) == Some(b"\r\n") {
            pos += 2;
        }
    }
    Ok(out)
}

fn antigravity_rpc(
    env: &AntigravityEnv,
    method: &str,
    body: &Value,
) -> Result<Value, CuaError> {
    let addr_raw = env.ls_address.as_deref().ok_or_else(|| {
        CuaError::new(CuaErrorCode::AppUnavailable, "ANTIGRAVITY_LS_ADDRESS is unset")
    })?;
    let csrf = env.csrf_token.as_deref().ok_or_else(|| {
        CuaError::new(CuaErrorCode::AppUnavailable, "ANTIGRAVITY_CSRF_TOKEN is unset")
    })?;
    let (host_header, sock_addrs) = parse_loopback_addr(addr_raw)?;
    let payload = serde_json::to_vec(body)
        .map_err(|e| CuaError::new(CuaErrorCode::InternalError, format!("JSON encode error: {e}")))?;

    let mut stream = connect_loopback_stream(&sock_addrs, NATIVE_HTTP_TIMEOUT).map_err(|e| {
        CuaError::new(
            CuaErrorCode::AppUnavailable,
            format!("Antigravity ConversationService connect failed ({host_header}): {e}"),
        )
    })?;
    stream
        .set_read_timeout(Some(NATIVE_HTTP_TIMEOUT))
        .map_err(|e| CuaError::new(CuaErrorCode::InternalError, format!("set_read_timeout: {e}")))?;
    stream
        .set_write_timeout(Some(NATIVE_HTTP_TIMEOUT))
        .map_err(|e| CuaError::new(CuaErrorCode::InternalError, format!("set_write_timeout: {e}")))?;

    let req = format!(
        "POST /product.v1.ConversationService/{method} HTTP/1.1\r\n\
         Host: {host_header}\r\n\
         Content-Type: application/json\r\n\
         Connect-Protocol-Version: 1\r\n\
         x-antigravity-csrf-token: {csrf}\r\n\
         Content-Length: {}\r\n\
         Connection: close\r\n\r\n",
        payload.len()
    );
    stream.write_all(req.as_bytes()).map_err(|e| {
        CuaError::new(CuaErrorCode::InternalError, format!("HTTP write failed: {e}"))
    })?;
    stream.write_all(&payload).map_err(|e| {
        CuaError::new(CuaErrorCode::InternalError, format!("HTTP body write failed: {e}"))
    })?;
    stream.flush().map_err(|e| {
        CuaError::new(CuaErrorCode::InternalError, format!("HTTP flush failed: {e}"))
    })?;

    let mut buf = Vec::new();
    let mut chunk = [0u8; 4096];
    loop {
        let n = stream.read(&mut chunk).map_err(|e| {
            CuaError::new(CuaErrorCode::InternalError, format!("HTTP read failed: {e}"))
        })?;
        if n == 0 {
            break;
        }
        if buf.len() + n > MAX_HTTP_RESPONSE_BYTES {
            return Err(CuaError::new(
                CuaErrorCode::InternalError,
                "Antigravity HTTP response exceeded size cap",
            ));
        }
        buf.extend_from_slice(&chunk[..n]);
    }
    let split = buf
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .ok_or_else(|| CuaError::new(CuaErrorCode::InternalError, "Malformed HTTP response"))?;
    let head = String::from_utf8_lossy(&buf[..split]);
    let status_line = head.lines().next().unwrap_or("");
    let status_code: u16 = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);
    let raw_body = &buf[split + 4..];
    let is_chunked = head.lines().any(|l| {
        l.to_ascii_lowercase().starts_with("transfer-encoding:")
            && l.to_ascii_lowercase().contains("chunked")
    });
    let decoded_body;
    let body_bytes: &[u8] = if is_chunked {
        decoded_body = decode_chunked_body(raw_body)?;
        &decoded_body
    } else {
        raw_body
    };
    if !(200..300).contains(&status_code) {
        let body_text = String::from_utf8_lossy(body_bytes);
        return Err(CuaError::new(
            CuaErrorCode::InternalError,
            format!("{method} HTTP {status_code}: {body_text}"),
        ));
    }
    serde_json::from_slice(body_bytes).map_err(|e| {
        CuaError::new(
            CuaErrorCode::InternalError,
            format!("{method} invalid JSON: {e}"),
        )
    })
}

pub fn antigravity_get_conversation(
    env: &AntigravityEnv,
    conversation_id: &str,
) -> Result<Value, CuaError> {
    antigravity_rpc(
        env,
        "GetConversation",
        &json!({ "conversationId": conversation_id }),
    )
}

fn antigravity_create_conversation(
    env: &AntigravityEnv,
    project: Option<&str>,
    title: Option<&str>,
    model: Option<&str>,
    tags: Option<&[String]>,
    prompt: Option<&str>,
) -> Result<Value, CuaError> {
    let mut body = serde_json::Map::new();
    if let Some(p) = project.map(str::trim).filter(|s| !s.is_empty()) {
        body.insert("projectId".to_string(), Value::String(p.to_string()));
    }
    if let Some(t) = title.map(str::trim).filter(|s| !s.is_empty()) {
        body.insert("title".to_string(), Value::String(t.to_string()));
    }
    if let Some(m) = model.map(str::trim).filter(|s| !s.is_empty()) {
        body.insert("model".to_string(), Value::String(m.to_string()));
    }
    if let Some(tg) = tags {
        if !tg.is_empty() {
            body.insert(
                "tags".to_string(),
                Value::Array(tg.iter().map(|s| Value::String(s.clone())).collect()),
            );
        }
    }
    if let Some(pr) = prompt.map(str::trim).filter(|s| !s.is_empty()) {
        body.insert("prompt".to_string(), json!([{ "text": pr }]));
    }
    antigravity_rpc(env, "CreateConversation", &Value::Object(body))
}

fn read_clipboard_bytes() -> Option<Vec<u8>> {
    #[cfg(target_os = "macos")]
    {
        let out = Command::new("pbpaste").output().ok()?;
        if out.status.success() {
            Some(out.stdout)
        } else {
            None
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        None
    }
}

fn write_clipboard_bytes(bytes: &[u8]) -> Result<(), CuaError> {
    #[cfg(target_os = "macos")]
    {
        let mut child = Command::new("pbcopy")
            .stdin(Stdio::piped())
            .spawn()
            .map_err(|e| CuaError::new(CuaErrorCode::InternalError, format!("pbcopy spawn: {e}")))?;
        if let Some(mut stdin) = child.stdin.take() {
            stdin.write_all(bytes).map_err(|e| {
                CuaError::new(CuaErrorCode::InternalError, format!("pbcopy write: {e}"))
            })?;
        }
        let status = child
            .wait()
            .map_err(|e| CuaError::new(CuaErrorCode::InternalError, format!("pbcopy wait: {e}")))?;
        if !status.success() {
            return Err(CuaError::new(
                CuaErrorCode::InternalError,
                format!("pbcopy exited with {status}"),
            ));
        }
        Ok(())
    }
    #[cfg(not(target_os = "macos"))]
    {
        Err(CuaError::new(
            CuaErrorCode::UnsupportedPlatform,
            format!("clipboard unavailable ({} bytes)", bytes.len()),
        ))
    }
}

struct ClipboardRestoreGuard {
    original: Option<Vec<u8>>,
}

impl Drop for ClipboardRestoreGuard {
    fn drop(&mut self) {
        if let Some(bytes) = self.original.take() {
            match write_clipboard_bytes(&bytes) {
                Ok(()) => (),
                Err(_) => (),
            }
        }
    }
}

fn req_str(params: &Value, key: &str) -> Result<String, CuaError> {
    params
        .get(key)
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .ok_or_else(|| CuaError::invalid(format!("Missing required string param `{key}`")))
}

fn opt_str(params: &Value, key: &str) -> Option<String> {
    params
        .get(key)
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn opt_bool(params: &Value, key: &str) -> Option<bool> {
    params.get(key).and_then(|v| v.as_bool())
}

fn opt_u64(params: &Value, key: &str) -> Option<u64> {
    params.get(key).and_then(|v| v.as_u64())
}

fn opt_str_vec(params: &Value, key: &str) -> Option<Vec<String>> {
    params.get(key).and_then(|v| v.as_array()).map(|arr| {
        arr.iter()
            .filter_map(|x| x.as_str().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string))
            .collect()
    })
}

fn bind_ai_app<B: PlatformBackend>(
    engine: &mut CuaEngine<B>,
    selector: &str,
) -> Result<(String, &'static AiAppSpec), CuaError> {
    let spec = resolve_ai_app(selector).ok_or_else(|| {
        CuaError::invalid(format!(
            "Unsupported AI app `{selector}`; registered apps: {}",
            AI_APP_CAPABILITY_TABLE
                .iter()
                .map(|s| s.bundle_id)
                .collect::<Vec<_>>()
                .join(", ")
        ))
    })?;
    let bound = engine.execute_op(OpRequest {
        op: "get_app".to_string(),
        params: json!({ "selector": spec.bundle_id }),
    })?;
    let handle = bound
        .data
        .get("appHandle")
        .and_then(|v| v.as_str())
        .map(str::to_string)
        .ok_or_else(|| CuaError::new(CuaErrorCode::AppUnavailable, "get_app missing appHandle"))?;
    Ok((handle, spec))
}

fn select_main_window_id(wins: &[WindowInfo]) -> Option<u32> {
    let area = |w: &WindowInfo| -> f64 {
        if w.bounds.width.is_finite()
            && w.bounds.height.is_finite()
            && w.bounds.width > 0.0
            && w.bounds.height > 0.0
        {
            w.bounds.width * w.bounds.height
        } else {
            0.0
        }
    };
    wins.iter()
        .filter(|w| w.layer == 0)
        .max_by(|a, b| area(a).total_cmp(&area(b)))
        .or_else(|| wins.iter().max_by(|a, b| area(a).total_cmp(&area(b))))
        .map(|w| w.window_id)
}

fn resolve_main_window_id<B: PlatformBackend>(
    engine: &mut CuaEngine<B>,
    app_handle: &str,
) -> Option<u32> {
    for on_screen_only in [true, false] {
        let out = engine
            .execute_op(OpRequest {
                op: "list_windows".to_string(),
                params: json!({ "appHandle": app_handle, "onScreenOnly": on_screen_only }),
            })
            .ok()?;
        let wins: Vec<WindowInfo> = serde_json::from_value(out.data).ok()?;
        if let Some(wid) = select_main_window_id(&wins) {
            return Some(wid);
        }
    }
    None
}

fn ensure_frontmost<B: PlatformBackend>(
    engine: &mut CuaEngine<B>,
    app_handle: &str,
) -> bool {
    match engine.execute_op(OpRequest {
        op: "activate".to_string(),
        params: json!({ "appHandle": app_handle }),
    }) {
        Ok(_) => {
            thread::sleep(Duration::from_millis(80));
            true
        }
        Err(_) => false,
    }
}

fn fetch_ax_tree_with_options<B: PlatformBackend>(
    engine: &mut CuaEngine<B>,
    app_handle: &str,
    window_id: Option<u32>,
    include_menus: bool,
) -> Result<AxTreeResult, CuaError> {
    let mut params = json!({
        "appHandle": app_handle,
        "details": true,
        "maxElements": 1500,
        "maxDepth": 35,
        "includeMenus": include_menus
    });
    if let Some(wid) = window_id {
        if let Some(obj) = params.as_object_mut() {
            obj.insert("windowId".to_string(), json!(wid));
        }
    }
    let out = engine.execute_op(OpRequest {
        op: "ax_tree".to_string(),
        params,
    })?;
    serde_json::from_value(out.data).map_err(|e| {
        CuaError::new(CuaErrorCode::InternalError, format!("ax_tree decode failed: {e}"))
    })
}

fn fetch_ax_tree<B: PlatformBackend>(
    engine: &mut CuaEngine<B>,
    app_handle: &str,
    window_id: Option<u32>,
) -> Result<AxTreeResult, CuaError> {
    fetch_ax_tree_with_options(engine, app_handle, window_id, false)
}

fn matches_menu_trigger(label: &str, keywords: &[&str]) -> bool {
    let lower = label.trim().to_lowercase();
    if lower.is_empty() || lower.chars().count() > 28 {
        return false;
    }
    keywords.iter().any(|kw| {
        let k = kw.to_lowercase();
        if k == "+" || k == "add" || k == "more" || k == "open" {
            lower == k
        } else {
            lower == k || lower.contains(&k)
        }
    })
}

fn find_folder_mode_trigger<'a>(nodes: &'a [AxNode], spec: &AiAppSpec) -> Option<&'a AxNode> {
    if spec.folder_mode_keywords.is_empty() {
        return None;
    }
    nodes.iter().find(|n| {
        if !is_interactive_role(&n.role) || !is_enabled(n) {
            return false;
        }
        let ident = n.identifier.as_deref().unwrap_or("").trim().to_lowercase();
        let vis = node_visible_label(n).trim().to_lowercase();
        spec.folder_mode_keywords.iter().any(|kw| {
            let k = kw.to_lowercase();
            ident == k || vis == k
        })
    })
}

fn find_attach_menu_item<'a>(
    nodes: &'a [AxNode],
    spec: &AiAppSpec,
    folder_path: Option<&str>,
) -> Option<&'a AxNode> {
    // 1. Prefer an existing recent-folder AXMenuItem whose AXValue exactly matches folder_path.
    if let Some(fp) = folder_path.map(|s| s.trim().trim_end_matches('/')) {
        if !fp.is_empty() {
            if let Some(exact_recent) = nodes.iter().find(|n| {
                n.role == "AXMenuItem"
                    && is_enabled(n)
                    && n.value
                        .as_deref()
                        .map(|v| v.trim().trim_end_matches('/').eq(fp))
                        .unwrap_or(false)
            }) {
                return Some(exact_recent);
            }
        }
    }
    // 2. Match action item (e.g. "Add new folder…", "Connect folders").
    let matches_item = |n: &AxNode| -> bool {
        let vis = node_visible_label(n);
        let lower = vis.trim().to_lowercase();
        if lower.is_empty() {
            return false;
        }
        spec.attach_menu_item_keywords.iter().any(|kw| {
            let k = kw.to_lowercase();
            lower == k || lower.contains(&k)
        })
    };
    nodes
        .iter()
        .find(|n| n.role == "AXMenuItem" && is_enabled(n) && matches_item(n))
        .or_else(|| {
            nodes
                .iter()
                .find(|n| is_interactive_role(&n.role) && is_enabled(n) && matches_item(n))
        })
}

fn dismiss_open_menu<B: PlatformBackend>(engine: &mut CuaEngine<B>, app_handle: &str) {
    let _ = engine.execute_op(OpRequest {
        op: "press_key".to_string(),
        params: json!({
            "appHandle": app_handle,
            "key": "escape",
            "useSystemInput": true
        }),
    });
    thread::sleep(Duration::from_millis(100));
}

fn find_attach_menu_trigger<'a>(nodes: &'a [AxNode], spec: &AiAppSpec) -> Option<&'a AxNode> {
    nodes.iter().find(|n| {
        is_interactive_role(&n.role)
            && is_enabled(n)
            && matches_menu_trigger(&node_label(n), spec.attach_menu_keywords)
    })
}

fn find_new_topic_button<'a>(
    nodes: &'a [AxNode],
    spec: &AiAppSpec,
    has_project: bool,
) -> Option<&'a AxNode> {
    let mut best: Option<(&AxNode, i32)> = None;
    for node in nodes {
        if !is_interactive_role(&node.role) || !is_enabled(node) {
            continue;
        }
        let vis = node_visible_label(node);
        let lower = vis.trim().to_lowercase();
        if lower.is_empty() {
            continue;
        }
        if !has_project && (lower.contains("项目主页") || lower.contains("更多")) {
            continue;
        }
        let Some((kw_idx, kw)) = spec
            .new_topic_keywords
            .iter()
            .enumerate()
            .find(|(_, kw)| contains_keyword_with_word_boundary(&lower, kw))
        else {
            continue;
        };
        let mut score = (spec.new_topic_keywords.len().saturating_sub(kw_idx) as i32) * 10;
        let kw_lower = kw.to_lowercase();
        if lower == kw_lower {
            score += 20;
        } else if lower.starts_with(&kw_lower) {
            score += 10;
        }
        if lower.chars().count() <= kw_lower.chars().count() + 8 {
            score += 5;
        }
        if matches!(node.role.as_str(), "AXButton") {
            score += 3;
        }
        let replace = match best {
            None => true,
            Some((_, bs)) => score > bs,
        };
        if replace {
            best = Some((node, score));
        }
    }
    best.map(|(n, _)| n)
}

fn find_ax_element_by_keywords<'a>(
    nodes: &'a [AxNode],
    keywords: &[&str],
    prefer_interactive: bool,
) -> Option<&'a AxNode> {
    nodes.iter().find(|n| {
        if prefer_interactive && !is_interactive_role(&n.role) {
            return false;
        }
        is_enabled(n) && matches_any_keyword(&node_label(n), keywords)
    })
}

fn try_resolve_via_flywheel(
    ax: &AxTreeResult,
    intent: &str,
    query: Option<&str>,
    flywheel_decide: &dyn Fn(&Value) -> Result<Value, String>,
) -> Option<String> {
    let opts = ProjectOptions {
        query_text: query.map(str::to_string),
        allow_destructive: false,
        ..ProjectOptions::default()
    };
    let cands = project_candidates(ax, None, None, &opts);
    if cands.is_empty() {
        return None;
    }
    let goal_vec = goal_vec_for_ai_intent(intent);
    let wire_cands: Vec<Value> = cands
        .iter()
        .map(|c| {
            json!({
                "cand_id": c.cand_id,
                "features": c.features.to_vec(),
                "legal": c.legal
            })
        })
        .collect();
    let req = json!({
        "goal_vec": goal_vec,
        "threshold": NN_DECIDE_THRESHOLD,
        "allow_uncalibrated_eval": false,
        "candidates": wire_cands
    });
    let resp = flywheel_decide(&req).ok()?;
    if resp.get("decision").and_then(|v| v.as_str()) != Some("select") {
        return None;
    }
    let chosen_id = resp.get("chosen_cand_id").and_then(|v| v.as_str())?;
    cands
        .iter()
        .find(|c| c.cand_id == chosen_id)
        .and_then(|c| c.element_id.clone())
}

fn goal_vec_for_ai_intent(intent: &str) -> Vec<f64> {
    let ctx = GoalContext {
        require_active_container: false,
        in_modal: false,
        allow_destructive: false,
        prefer_primary: true,
    };
    let mut vec = match crate::cua::candidate_ir::encode_goal_shorthand(intent, "click", &ctx) {
        Ok(v) => v.to_vec(),
        Err(_) => vec![0.0f64; 16],
    };
    if intent == "new_topic" {
        vec[5] = 1.0;
        vec[9] = 1.0;
    } else if intent == "attach_folder" {
        vec[6] = 1.0;
        vec[9] = 1.0;
    } else if intent == "composer" {
        vec[2] = 1.0;
        vec[8] = 1.0;
    }
    vec
}

fn click_or_invoke<B: PlatformBackend>(
    engine: &mut CuaEngine<B>,
    app_handle: &str,
    element_id: &str,
) -> Result<(), CuaError> {
    match engine.execute_op(OpRequest {
        op: "invoke".to_string(),
        params: json!({ "appHandle": app_handle, "elementId": element_id }),
    }) {
        Ok(_) => Ok(()),
        Err(_) => {
            engine.execute_op(OpRequest {
                op: "click".to_string(),
                params: json!({
                    "appHandle": app_handle,
                    "elementId": element_id,
                    "useSystemInput": true
                }),
            })?;
            Ok(())
        }
    }
}

fn click_system_input<B: PlatformBackend>(
    engine: &mut CuaEngine<B>,
    app_handle: &str,
    element_id: &str,
) -> Result<(), CuaError> {
    engine.execute_op(OpRequest {
        op: "click".to_string(),
        params: json!({
            "appHandle": app_handle,
            "elementId": element_id,
            "useSystemInput": true
        }),
    })?;
    Ok(())
}

fn composer_has_text(tree: &AxTreeResult, expected: &str, spec: &AiAppSpec) -> bool {
    let obs = classify_ai_turn_state(tree, None, None, 0, spec);
    let Some(actual) = obs.composer_text else {
        return false;
    };
    let actual_norm = normalize_ws_lower(&actual);
    let exp_norm = normalize_ws_lower(expected);
    if actual_norm.is_empty() {
        return false;
    }
    let prefix: String = exp_norm.chars().take(12).collect();
    actual_norm.contains(&prefix) || !actual_norm.is_empty()
}

fn paste_and_submit<B: PlatformBackend>(
    engine: &mut CuaEngine<B>,
    app_handle: &str,
    window_id: Option<u32>,
    composer_id: Option<&str>,
    send_id: Option<&str>,
    text: &str,
    clear_first: bool,
    spec: &AiAppSpec,
) -> Result<(), CuaError> {
    let _activated = ensure_frontmost(engine, app_handle);
    if let Some(cid) = composer_id {
        if !spec.uses_paste_input {
            let set_ok = engine
                .execute_op(OpRequest {
                    op: "set_value".to_string(),
                    params: json!({ "appHandle": app_handle, "elementId": cid, "value": text }),
                })
                .is_ok();
            if set_ok {
                let verified_written = fetch_ax_tree(engine, app_handle, window_id)
                    .ok()
                    .map(|t| composer_has_text(&t, text, spec))
                    .unwrap_or(false);
                if verified_written {
                    if let Some(sid) = send_id {
                        if click_or_invoke(engine, app_handle, sid).is_ok() {
                            return Ok(());
                        }
                    }
                    engine.execute_op(OpRequest {
                        op: "press_key".to_string(),
                        params: json!({
                            "appHandle": app_handle,
                            "key": spec.submit_key,
                            "useSystemInput": true
                        }),
                    })?;
                    return Ok(());
                }
            }
        }
        click_system_input(engine, app_handle, cid)?;
        thread::sleep(Duration::from_millis(120));
    }
    if clear_first {
        engine.execute_op(OpRequest {
            op: "press_key".to_string(),
            params: json!({
                "appHandle": app_handle,
                "key": "a",
                "modifiers": ["cmd"],
                "useSystemInput": true
            }),
        })?;
        thread::sleep(Duration::from_millis(40));
    }
    engine.execute_op(OpRequest {
        op: "paste".to_string(),
        params: json!({ "appHandle": app_handle, "text": text }),
    })?;
    thread::sleep(Duration::from_millis(150));

    // Verify composer actually received pasted text before hitting Return; retry once after Escape+activate.
    let mut landed = fetch_ax_tree(engine, app_handle, window_id)
        .ok()
        .map(|t| composer_has_text(&t, text, spec))
        .unwrap_or(true);
    if !landed {
        if let Some(cid) = composer_id {
            dismiss_open_menu(engine, app_handle);
            let _ = ensure_frontmost(engine, app_handle);
            let fresh_cid = fetch_ax_tree(engine, app_handle, window_id)
                .ok()
                .and_then(|t| classify_ai_turn_state(&t, None, None, 0, spec).composer_element_id)
                .unwrap_or_else(|| cid.to_string());
            let _ = click_system_input(engine, app_handle, &fresh_cid);
            thread::sleep(Duration::from_millis(150));
            engine.execute_op(OpRequest {
                op: "paste".to_string(),
                params: json!({ "appHandle": app_handle, "text": text }),
            })?;
            thread::sleep(Duration::from_millis(200));
            landed = fetch_ax_tree(engine, app_handle, window_id)
                .ok()
                .map(|t| composer_has_text(&t, text, spec))
                .unwrap_or(false);
            if !landed {
                let set_ok = engine
                    .execute_op(OpRequest {
                        op: "set_value".to_string(),
                        params: json!({ "appHandle": app_handle, "elementId": fresh_cid, "value": text }),
                    })
                    .is_ok();
                if set_ok {
                    thread::sleep(Duration::from_millis(120));
                    landed = fetch_ax_tree(engine, app_handle, window_id)
                        .ok()
                        .map(|t| composer_has_text(&t, text, spec))
                        .unwrap_or(false);
                }
            }
        }
    }
    if !landed && composer_id.is_some() {
        return Err(CuaError::new(
            CuaErrorCode::ElementUnavailable,
            "COMPOSER_PASTE_NO_EFFECT: composer remained empty after click+paste retry; aborting submit",
        ));
    }

    if let Some(sid) = send_id {
        if click_or_invoke(engine, app_handle, sid).is_ok() {
            return Ok(());
        }
    }
    engine.execute_op(OpRequest {
        op: "press_key".to_string(),
        params: json!({
            "appHandle": app_handle,
            "key": spec.submit_key,
            "useSystemInput": true
        }),
    })?;
    Ok(())
}

fn extract_via_copy_button<B: PlatformBackend>(
    engine: &mut CuaEngine<B>,
    app_handle: &str,
    copy_element_id: &str,
) -> Option<String> {
    let _guard = ClipboardRestoreGuard {
        original: read_clipboard_bytes(),
    };
    let invoked = engine
        .execute_op(OpRequest {
            op: "invoke".to_string(),
            params: json!({ "appHandle": app_handle, "elementId": copy_element_id }),
        })
        .is_ok()
        || click_system_input(engine, app_handle, copy_element_id).is_ok();
    if !invoked {
        return None;
    }
    thread::sleep(Duration::from_millis(COPY_SETTLE_MS));
    let bytes = read_clipboard_bytes()?;
    let text = String::from_utf8(bytes).ok()?;
    let trimmed = text.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

fn capture_ocr_for_window<B: PlatformBackend>(
    engine: &mut CuaEngine<B>,
    app_handle: &str,
    window_id: Option<u32>,
) -> Option<OcrResult> {
    let wid = window_id.or_else(|| resolve_main_window_id(engine, app_handle))?;
    let shot_out = engine
        .execute_op(OpRequest {
            op: "screenshot".to_string(),
            params: json!({ "appHandle": app_handle, "windowId": wid }),
        })
        .ok()?;
    let shot = shot_out.screenshot?;
    let png_bytes = BASE64_STD.decode(&shot.data_base64).ok()?;
    engine
        .platform_backend()
        .ocr_png(&png_bytes, shot.bounds)
        .ok()
}

fn extract_via_ocr_fallback<B: PlatformBackend>(
    engine: &mut CuaEngine<B>,
    app_handle: &str,
    window_id: Option<u32>,
    spec: &AiAppSpec,
) -> Option<String> {
    let ocr = capture_ocr_for_window(engine, app_handle, window_id)?;
    extract_reply_text_ocr(&ocr, spec)
}

fn has_badge_in_ocr(ocr: &OcrResult, folder_path: &str) -> Option<String> {
    let clean_path = folder_path.trim().trim_end_matches('/');
    let base_name = std::path::Path::new(clean_path)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(clean_path)
        .to_lowercase();
    let path_lower = clean_path.to_lowercase();
    if base_name.is_empty() {
        return None;
    }
    ocr.boxes.iter().find_map(|b| {
        let lower = b.text.to_lowercase();
        if lower.contains(&path_lower) || lower.contains(&base_name) {
            Some(b.text.trim().to_string())
        } else {
            None
        }
    })
}

fn is_blank_session_confirmed(
    before: &AiTurnObservation,
    after: &AiTurnObservation,
    delta: Option<&AxStateDelta>,
) -> bool {
    if after.composer_text.is_some() || after.has_stop || after.has_copy || after.has_regenerate {
        return false;
    }
    let before_txt = before.reply_text.as_deref().map(str::trim).unwrap_or("");
    let after_txt = after.reply_text.as_deref().map(str::trim).unwrap_or("");
    let before_len = before_txt.chars().count();
    let after_len = after_txt.chars().count();
    let before_had_reply = before.has_stop || before.has_copy || before.has_regenerate || before_len > 80;
    if before_had_reply {
        if after_txt.is_empty() {
            return true;
        }
        if after_txt == before_txt {
            return false;
        }
        if let Some(d) = delta {
            if !d.progressed && after_len > 80 {
                return false;
            }
        }
        if before_len > 80 && after_len > 80 && after_len.saturating_mul(2) >= before_len {
            return false;
        }
        return true;
    }
    true
}

fn is_prompt_echo_only(
    reply_text: Option<&str>,
    baseline_reply: Option<&str>,
    prompt: &str,
) -> bool {
    let cur = reply_text.unwrap_or("").trim();
    if cur.is_empty() {
        return true;
    }
    let base = baseline_reply.unwrap_or("").trim();
    let delta = if !base.is_empty() && cur.starts_with(base) {
        cur[base.len()..].trim()
    } else {
        cur
    };
    let p = prompt.trim();
    !p.is_empty() && (delta == p || delta.lines().all(|l| l.trim().is_empty() || l.trim() == p))
}

fn extract_reply_delta(reply_text: Option<&str>, baseline_reply: Option<&str>) -> Option<String> {
    let cur = reply_text?.trim();
    if cur.is_empty() {
        return None;
    }
    let base = baseline_reply.unwrap_or("").trim();
    if !base.is_empty() && cur.starts_with(base) {
        let suffix = cur[base.len()..].trim();
        if !suffix.is_empty() {
            return Some(suffix.to_string());
        }
    }
    Some(cur.to_string())
}

fn find_folder_access_allow_button<'a>(nodes: &'a [AxNode], folder_path: &str) -> Option<&'a AxNode> {
    let clean_path = folder_path.trim().trim_end_matches('/');
    let base_name = std::path::Path::new(clean_path)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(clean_path)
        .to_lowercase();
    let has_access_prompt = nodes.iter().any(|n| {
        if !matches!(n.role.as_str(), "AXStaticText" | "AXHeading" | "AXSheet" | "AXDialog") {
            return false;
        }
        let txt = node_visible_label(n).to_lowercase();
        (txt.contains("allow") && txt.contains("access"))
            || txt.contains("allow gemini to access")
            || txt.contains("允许访问")
            || (!base_name.is_empty() && txt.contains(&base_name) && (txt.contains("allow") || txt.contains("允许")))
    });
    if !has_access_prompt {
        return None;
    }
    nodes
        .iter()
        .find(|n| {
            n.role == "AXButton"
                && is_enabled(n)
                && n.identifier.as_deref() == Some("action-button-1")
                && {
                    let vis = node_visible_label(n).trim().to_lowercase();
                    vis == "allow" || vis == "允许"
                }
        })
        .or_else(|| {
            nodes.iter().find(|n| {
                n.role == "AXButton"
                    && is_enabled(n)
                    && {
                        let vis = node_visible_label(n).trim().to_lowercase();
                        vis == "allow" || vis == "允许"
                    }
            })
        })
}

fn confirm_folder_access_if_present<B: PlatformBackend>(
    engine: &mut CuaEngine<B>,
    app_handle: &str,
    window_id: Option<u32>,
    folder_path: &str,
) -> bool {
    let Ok(tree) = fetch_ax_tree(engine, app_handle, window_id) else {
        return false;
    };
    let Some(allow_btn) = find_folder_access_allow_button(&tree.nodes, folder_path) else {
        return false;
    };
    let allow_id = allow_btn.element_id.clone();
    if click_or_invoke(engine, app_handle, &allow_id).is_ok() {
        thread::sleep(Duration::from_millis(500));
        true
    } else {
        false
    }
}

fn has_badge_in_ax(ax: &AxTreeResult, folder_path: &str) -> Option<String> {
    let clean_path = folder_path.trim().trim_end_matches('/');
    let base_name = std::path::Path::new(clean_path)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(clean_path)
        .to_lowercase();
    let path_lower = clean_path.to_lowercase();
    if base_name.is_empty() {
        return None;
    }
    ax.nodes.iter().find_map(|n| {
        let lbl = node_label(n);
        let lower = lbl.to_lowercase();
        if lower.contains(&path_lower) || lower.contains(&base_name) {
            Some(lbl)
        } else {
            None
        }
    })
}

fn has_project_header_in_ax(ax: &AxTreeResult, project: &str) -> Option<String> {
    let needle = project.trim().to_lowercase();
    if needle.is_empty() {
        return None;
    }
    ax.nodes.iter().find_map(|n| {
        let lbl = node_label(n);
        if lbl.to_lowercase().contains(&needle) {
            Some(lbl)
        } else {
            None
        }
    })
}

fn handle_new_topic<B: PlatformBackend>(
    args: &Value,
    engine: &mut CuaEngine<B>,
    flywheel_decide: &dyn Fn(&Value) -> Result<Value, String>,
    agy_env: &AntigravityEnv,
) -> Result<Value, CuaError> {
    let app_selector = req_str(args, "app")?;
    let spec = resolve_ai_app(&app_selector).ok_or_else(|| {
        CuaError::invalid(format!("Unsupported AI app `{app_selector}`"))
    })?;
    let project = opt_str(args, "project").or_else(|| opt_str(args, "projectId"));
    let title = opt_str(args, "title");
    let model = opt_str(args, "model");
    let tags = opt_str_vec(args, "tags");
    let prompt = opt_str(args, "prompt");

    if spec.native_topic_api == NativeTopicApi::AntigravityConversationService
        && agy_env.is_native_available()
    {
        let resp = antigravity_create_conversation(
            agy_env,
            project.as_deref(),
            title.as_deref(),
            model.as_deref(),
            tags.as_deref(),
            prompt.as_deref(),
        )?;
        let conv = resp.get("conversation").cloned().unwrap_or_else(|| resp.clone());
        let conversation_id = conv
            .get("id")
            .or_else(|| resp.get("conversationId"))
            .or_else(|| resp.get("id"))
            .and_then(|v| v.as_str())
            .map(str::to_string);
        let run_state = conv
            .get("runState")
            .or_else(|| conv.get("state").and_then(|s| s.get("runState")))
            .or_else(|| resp.get("runState"))
            .and_then(|v| v.as_str())
            .map(str::to_string);
        return Ok(json!({
            "ok": conversation_id.is_some(),
            "method": "native_http",
            "app": app_selector,
            "bundleId": spec.bundle_id,
            "nativeTopicApi": "antigravity_conversation_service",
            "conversationId": conversation_id,
            "runState": run_state,
            "conversation": conv,
        }));
    }

    let t_start = Instant::now();
    let (handle, _) = bind_ai_app(engine, spec.bundle_id)?;
    let activated = ensure_frontmost(engine, &handle);
    let window_id = resolve_main_window_id(engine, &handle);
    let before = fetch_ax_tree(engine, &handle, window_id)?;
    let before_obs = classify_ai_turn_state(&before, None, None, 0, spec);

    let mid = if let Some(ref proj) = project {
        let proj_el = try_resolve_via_flywheel(&before, "select_card_action", Some(proj), flywheel_decide)
            .or_else(|| {
                before
                    .nodes
                    .iter()
                    .find(|n| is_interactive_role(&n.role) && node_label(n).to_lowercase().contains(&proj.to_lowercase()))
                    .map(|n| n.element_id.clone())
            });
        if let Some(el_id) = proj_el {
            click_or_invoke(engine, &handle, &el_id)?;
            thread::sleep(Duration::from_millis(UI_SETTLE_MS));
        }
        fetch_ax_tree(engine, &handle, window_id)?
    } else {
        before.clone()
    };

    let (btn_id, mut resolved_by) = match find_new_topic_button(&mid.nodes, spec, project.is_some()) {
        Some(n) => (Some(n.element_id.clone()), "ax_spec_match"),
        None => match try_resolve_via_flywheel(&mid, "new_topic", None, flywheel_decide) {
            Some(id) => (Some(id), "nn_v2"),
            None => (None, "none"),
        },
    };

    let mut used_shortcut_fallback = false;
    let mut after = mid.clone();
    let mut obs = classify_ai_turn_state(&after, None, None, 0, spec);
    let mut blank_confirmed = false;
    let mut timings: Vec<String> = vec![format!("before:{}ms", t_start.elapsed().as_millis())];

    if let Some(ref el_id) = btn_id {
        if click_or_invoke(engine, &handle, el_id).is_ok() {
            thread::sleep(Duration::from_millis(UI_SETTLE_MS));
            after = fetch_ax_tree(engine, &handle, window_id)?;
            obs = classify_ai_turn_state(&after, None, None, 0, spec);
            let step_delta = diff_ax_trees(&before, &after);
            blank_confirmed = is_blank_session_confirmed(&before_obs, &obs, Some(&step_delta));
            timings.push(format!("invoke:{}ms", t_start.elapsed().as_millis()));
        }
        if !blank_confirmed {
            // Re-resolve button ID in `after` snapshot (previous snapshot ID is invalidated).
            let fresh_btn = find_new_topic_button(&after.nodes, spec, project.is_some())
                .map(|n| n.element_id.clone())
                .unwrap_or_else(|| el_id.clone());
            if click_system_input(engine, &handle, &fresh_btn).is_ok() {
                thread::sleep(Duration::from_millis(UI_SETTLE_MS + 150));
                after = fetch_ax_tree(engine, &handle, window_id)?;
                obs = classify_ai_turn_state(&after, None, None, 0, spec);
                let step_delta = diff_ax_trees(&before, &after);
                blank_confirmed = is_blank_session_confirmed(&before_obs, &obs, Some(&step_delta));
                timings.push(format!("sysclick:{}ms", t_start.elapsed().as_millis()));
                if blank_confirmed {
                    resolved_by = "system_click";
                }
            }
        }
    }

    if !blank_confirmed {
        used_shortcut_fallback = true;
        let _ = ensure_frontmost(engine, &handle);
        engine.execute_op(OpRequest {
            op: "press_key".to_string(),
            params: json!({
                "appHandle": handle,
                "key": "n",
                "modifiers": ["cmd"],
                "useSystemInput": true
            }),
        })?;
        thread::sleep(Duration::from_millis(UI_SETTLE_MS + 250));
        after = fetch_ax_tree(engine, &handle, window_id)?;
        obs = classify_ai_turn_state(&after, None, None, 0, spec);
        let step_delta = diff_ax_trees(&before, &after);
        blank_confirmed = is_blank_session_confirmed(&before_obs, &obs, Some(&step_delta));
        timings.push(format!("cmd_n:{}ms", t_start.elapsed().as_millis()));
        if blank_confirmed {
            resolved_by = "cmd_n_fallback";
        }
    }

    let composer_empty = obs.composer_text.is_none();
    let project_header = project
        .as_deref()
        .and_then(|p| has_project_header_in_ax(&after, p));
    let project_verified = project.is_none() || project_header.is_some();

    if !blank_confirmed {
        return Err(CuaError::new(
            CuaErrorCode::ElementUnavailable,
            format!(
                "BLANK_SESSION_NOT_CONFIRMED: `{}` did not confirm blank session (composerEmpty={composer_empty}, hasStop={}, hasCopy={}, hasRegenerate={}, usedShortcutFallback={used_shortcut_fallback}, stopEl={:?}, timings={:?})",
                spec.bundle_id, obs.has_stop, obs.has_copy, obs.has_regenerate, obs.stop_element_id, timings
            ),
        ));
    }
    if !project_verified {
        return Err(CuaError::new(
            CuaErrorCode::ElementUnavailable,
            format!(
                "PROJECT_NOT_VERIFIED: `{}` could not verify project `{}` after opening new topic",
                spec.bundle_id,
                project.as_deref().unwrap_or("")
            ),
        ));
    }

    let delta: AxStateDelta = diff_ax_trees(&before, &after);

    Ok(json!({
        "ok": true,
        "blankConfirmed": true,
        "method": "cua",
        "app": app_selector,
        "bundleId": spec.bundle_id,
        "windowId": window_id,
        "activated": activated,
        "needsManualAx": spec.needs_manual_ax,
        "resolvedBy": resolved_by,
        "usedShortcutFallback": used_shortcut_fallback,
        "composerEmpty": composer_empty,
        "hasStop": obs.has_stop,
        "hasCopy": obs.has_copy,
        "hasRegenerate": obs.has_regenerate,
        "baselineReply": obs.reply_text,
        "projectVerified": project_verified,
        "projectHeader": project_header,
        "state": obs.state.as_str(),
        "axDelta": delta,
    }))
}

fn handle_ask_turn<B: PlatformBackend>(
    args: &Value,
    engine: &mut CuaEngine<B>,
    flywheel_decide: &dyn Fn(&Value) -> Result<Value, String>,
) -> Result<Value, CuaError> {
    let app_selector = req_str(args, "app")?;
    let prompt = req_str(args, "prompt")?;
    let timeout_ms = opt_u64(args, "timeoutMs")
        .unwrap_or(DEFAULT_ASK_TIMEOUT_MS)
        .clamp(100, MAX_ASK_TIMEOUT_MS);
    let poll_ms = opt_u64(args, "pollMs")
        .unwrap_or(DEFAULT_POLL_MS)
        .clamp(MIN_POLL_MS, MAX_POLL_MS);
    let allow_overwrite = opt_bool(args, "allowOverwriteDraft").unwrap_or(false);
    let prefer_copy = opt_bool(args, "preferCopyExtract").unwrap_or(true);
    let use_ocr_fallback = opt_bool(args, "useOcrFallback").unwrap_or(true);
    let wait_for_completion = opt_bool(args, "waitForCompletion").unwrap_or(true);

    let (handle, spec) = bind_ai_app(engine, &app_selector)?;
    let window_id = resolve_main_window_id(engine, &handle);
    let before = fetch_ax_tree(engine, &handle, window_id)?;
    let initial_obs = classify_ai_turn_state(&before, None, None, 0, spec);

    if !allow_overwrite {
        if let Some(ref draft) = initial_obs.composer_text {
            return Err(CuaError::new(
                CuaErrorCode::PermissionDenied,
                format!(
                    "COMPOSER_NOT_EMPTY: existing draft ({} chars) present; set allowOverwriteDraft=true to replace",
                    draft.chars().count()
                ),
            ));
        }
    }

    let baseline_reply = initial_obs.reply_text.clone();
    let (composer_id, resolved_by) = match try_resolve_via_flywheel(&before, "composer", None, flywheel_decide) {
        Some(id) => (Some(id), "nn_v2"),
        None => (initial_obs.composer_element_id.clone(), "ax_spec_match"),
    };
    if composer_id.is_none() {
        return Err(CuaError::new(
            CuaErrorCode::ElementUnavailable,
            format!("Could not locate composer input for `{}`", spec.bundle_id),
        ));
    }

    paste_and_submit(
        engine,
        &handle,
        window_id,
        composer_id.as_deref(),
        initial_obs.send_element_id.as_deref(),
        &prompt,
        allow_overwrite && initial_obs.composer_text.is_some(),
        spec,
    )?;

    if !wait_for_completion {
        return Ok(json!({
            "ok": true,
            "app": app_selector,
            "bundleId": spec.bundle_id,
            "windowId": window_id,
            "state": AiTurnState::Generating.as_str(),
            "submitted": true,
            "resolvedBy": resolved_by,
            "baselineReply": baseline_reply,
        }));
    }

    let start = Instant::now();
    let mut last_seen_reply: Option<String> = baseline_reply.clone();
    let mut quiet_ticks = 0u32;
    let mut ticks = 0u32;
    let mut saw_generating = false;

    loop {
        thread::sleep(Duration::from_millis(poll_ms));
        ticks += 1;
        let cur_ax = fetch_ax_tree(engine, &handle, window_id)?;
        let ax_probe = classify_ai_turn_state(&cur_ax, None, baseline_reply.as_deref(), 0, spec);
        let ocr_opt = if use_ocr_fallback
            && (cur_ax.quality.needs_auxiliary_perception
                || (!ax_probe.has_stop && !ax_probe.reply_changed && ticks >= 2 && ticks % 2 == 0))
        {
            capture_ocr_for_window(engine, &handle, window_id)
        } else {
            None
        };
        let probe = if ocr_opt.is_some() {
            classify_ai_turn_state(&cur_ax, ocr_opt.as_ref(), baseline_reply.as_deref(), 0, spec)
        } else {
            ax_probe
        };
        if probe.has_stop || probe.reply_growing {
            saw_generating = true;
        }
        if probe.reply_text.is_some() && probe.reply_text == last_seen_reply && probe.reply_changed {
            quiet_ticks = quiet_ticks.saturating_add(1);
        } else {
            quiet_ticks = 0;
            last_seen_reply = probe.reply_text.clone();
        }
        let obs = classify_ai_turn_state(&cur_ax, ocr_opt.as_ref(), baseline_reply.as_deref(), quiet_ticks, spec);
        let elapsed_ms = start.elapsed().as_millis() as u64;

        match obs.state {
            AiTurnState::Completed => {
                if !saw_generating
                    && !obs.has_copy
                    && !obs.has_regenerate
                    && is_prompt_echo_only(obs.reply_text.as_deref(), baseline_reply.as_deref(), &prompt)
                {
                    if elapsed_ms >= timeout_ms {
                        return Err(CuaError::new(
                            CuaErrorCode::CaptureTimeout,
                            format!("ai.ask_turn timed out after {elapsed_ms}ms awaiting assistant reply beyond prompt echo"),
                        ));
                    }
                    continue;
                }
                let mut extraction_source = if ocr_opt.is_some() && obs.source == "ocr" {
                    "ocr_fallback".to_string()
                } else {
                    "ax_delta".to_string()
                };
                let mut final_reply = extract_reply_delta(obs.reply_text.as_deref(), baseline_reply.as_deref())
                    .or_else(|| obs.reply_text.clone());
                if prefer_copy {
                    if let Some(ref copy_id) = obs.copy_element_id {
                        if let Some(copied) = extract_via_copy_button(engine, &handle, copy_id) {
                            final_reply = Some(copied);
                            extraction_source = "copy_button".to_string();
                        }
                    }
                }
                if final_reply.as_deref().unwrap_or("").trim().is_empty() && use_ocr_fallback {
                    if let Some(ocr_reply) = extract_via_ocr_fallback(engine, &handle, window_id, spec) {
                        final_reply = Some(ocr_reply);
                        extraction_source = "ocr_fallback".to_string();
                    }
                }
                let delta = diff_ax_trees(&before, &cur_ax);
                return Ok(json!({
                    "ok": true,
                    "app": app_selector,
                    "bundleId": spec.bundle_id,
                    "windowId": window_id,
                    "state": obs.state.as_str(),
                    "replyText": final_reply,
                    "extractionSource": extraction_source,
                    "resolvedBy": resolved_by,
                    "hasCopy": obs.has_copy,
                    "hasRegenerate": obs.has_regenerate,
                    "confidence": obs.confidence,
                    "elapsedMs": elapsed_ms,
                    "ticks": ticks,
                    "axDelta": delta,
                }));
            }
            AiTurnState::NeedsChoice | AiTurnState::NeedsInput | AiTurnState::NeedsApproval => {
                return Ok(json!({
                    "ok": true,
                    "app": app_selector,
                    "bundleId": spec.bundle_id,
                    "state": obs.state.as_str(),
                    "question": obs.question,
                    "options": obs.options,
                    "source": obs.source,
                    "replyText": obs.reply_text,
                    "resolvedBy": resolved_by,
                    "elapsedMs": elapsed_ms,
                    "ticks": ticks,
                }));
            }
            AiTurnState::Error => {
                return Ok(json!({
                    "ok": false,
                    "app": app_selector,
                    "bundleId": spec.bundle_id,
                    "state": obs.state.as_str(),
                    "error": obs.error_message,
                    "replyText": obs.reply_text,
                    "elapsedMs": elapsed_ms,
                    "ticks": ticks,
                }));
            }
            AiTurnState::Idle | AiTurnState::Generating => {
                if elapsed_ms >= timeout_ms {
                    return Err(CuaError::new(
                        CuaErrorCode::CaptureTimeout,
                        format!(
                            "ai.ask_turn timed out after {elapsed_ms}ms in state `{}`",
                            obs.state.as_str()
                        ),
                    ));
                }
            }
        }
    }
}

fn handle_answer_choice<B: PlatformBackend>(
    args: &Value,
    engine: &mut CuaEngine<B>,
    flywheel_decide: &dyn Fn(&Value) -> Result<Value, String>,
) -> Result<Value, CuaError> {
    let app_selector = req_str(args, "app")?;
    let option_id = opt_str(args, "optionId");
    let option_label = opt_str(args, "optionLabel");
    let text = opt_str(args, "text");
    if option_id.is_none() && option_label.is_none() && text.is_none() {
        return Err(CuaError::invalid(
            "ai.answer_choice requires at least one of optionId, optionLabel, or text",
        ));
    }

    let (handle, spec) = bind_ai_app(engine, &app_selector)?;
    let window_id = resolve_main_window_id(engine, &handle);
    let before = fetch_ax_tree(engine, &handle, window_id)?;
    let obs = classify_ai_turn_state(&before, None, None, 0, spec);

    let mut selected_option: Option<AiChoiceOption> = None;
    if option_id.is_some() || option_label.is_some() {
        let matched = obs.options.iter().find(|o| {
            let id_ok = option_id
                .as_deref()
                .map(|id| o.option_id.eq_ignore_ascii_case(id))
                .unwrap_or(true);
            let lbl_ok = option_label
                .as_deref()
                .map(|lbl| o.label.to_lowercase().contains(&lbl.to_lowercase()))
                .unwrap_or(true);
            id_ok && lbl_ok
        });
        let chosen = match matched {
            Some(c) => c.clone(),
            None => {
                let query = option_label.as_deref().or(option_id.as_deref());
                let nn_el = try_resolve_via_flywheel(&before, "select_card_action", query, flywheel_decide);
                let el_id = nn_el.ok_or_else(|| {
                    CuaError::new(
                        CuaErrorCode::ElementUnavailable,
                        format!(
                            "Option not found (optionId={option_id:?}, optionLabel={option_label:?}) among {} observed options",
                            obs.options.len()
                        ),
                    )
                })?;
                AiChoiceOption {
                    option_id: option_id.clone().unwrap_or_else(|| "nn_resolved".to_string()),
                    label: option_label.clone().unwrap_or_default(),
                    recommended: false,
                    element_id: Some(el_id),
                    bounds: None,
                }
            }
        };
        if let Some(ref el_id) = chosen.element_id {
            click_or_invoke(engine, &handle, el_id)?;
        } else if let Some(bounds) = chosen.bounds {
            let cx = bounds.x + bounds.width * 0.5;
            let cy = bounds.y + bounds.height * 0.5;
            engine.execute_op(OpRequest {
                op: "click".to_string(),
                params: json!({ "appHandle": handle, "x": cx, "y": cy }),
            })?;
        } else {
            return Err(CuaError::new(
                CuaErrorCode::ElementUnavailable,
                "Matched option has neither elementId nor bounds",
            ));
        }
        selected_option = Some(chosen);
        thread::sleep(Duration::from_millis(UI_SETTLE_MS));
    }

    let mut submitted_text = false;
    if let Some(ref reply_input) = text {
        paste_and_submit(
            engine,
            &handle,
            window_id,
            obs.composer_element_id.as_deref(),
            obs.send_element_id.as_deref(),
            reply_input,
            false,
            spec,
        )?;
        submitted_text = true;
        thread::sleep(Duration::from_millis(UI_SETTLE_MS));
    }

    let after = fetch_ax_tree(engine, &handle, window_id)?;
    let delta = diff_ax_trees(&before, &after);
    let post_obs = classify_ai_turn_state(&after, None, None, 0, spec);

    Ok(json!({
        "ok": delta.progressed || selected_option.is_some() || submitted_text,
        "app": app_selector,
        "bundleId": spec.bundle_id,
        "selectedOption": selected_option,
        "submittedText": submitted_text,
        "newState": post_obs.state.as_str(),
        "axDelta": delta,
    }))
}

fn handle_attach_folder<B: PlatformBackend>(
    args: &Value,
    engine: &mut CuaEngine<B>,
    flywheel_decide: &dyn Fn(&Value) -> Result<Value, String>,
) -> Result<Value, CuaError> {
    let app_selector = req_str(args, "app")?;
    let folder_path = req_str(args, "folderPath")?;
    let method_arg = opt_str(args, "method")
        .unwrap_or_else(|| "auto".to_string())
        .to_ascii_lowercase();
    if !matches!(method_arg.as_str(), "auto" | "open_panel" | "prompt_tool") {
        return Err(CuaError::invalid(format!(
            "Invalid attach_folder method `{method_arg}`; expected auto, open_panel, or prompt_tool"
        )));
    }

    let spec = resolve_ai_app(&app_selector).ok_or_else(|| {
        CuaError::invalid(format!("Unsupported AI app `{app_selector}`"))
    })?;
    if !spec.supports_attach_folder {
        return Err(CuaError::new(
            CuaErrorCode::UnsupportedPlatform,
            format!("App `{}` does not support attach_folder", spec.bundle_id),
        ));
    }

    let (handle, _) = bind_ai_app(engine, spec.bundle_id)?;
    let _activated = ensure_frontmost(engine, &handle);
    let window_id = resolve_main_window_id(engine, &handle);
    let mut before = fetch_ax_tree(engine, &handle, window_id)?;

    let use_open_panel = match method_arg.as_str() {
        "open_panel" => true,
        "prompt_tool" => false,
        _ => spec.folder_method == FolderMethod::OpenPanel,
    };

    let mut method_used = if use_open_panel { "open_panel" } else { "prompt_tool" };
    let mut fallback_used = false;
    let mut ran_open_panel = false;
    let mut used_nested_menu = false;
    let mut switched_mode = false;

    let try_open_panel = |engine: &mut CuaEngine<B>, handle: &str, folder_path: &str| -> Result<OpenPanelResult, CuaError> {
        let panel_out = engine.execute_op(OpRequest {
            op: "open_panel_select_folder".to_string(),
            params: json!({ "appHandle": handle, "folderPath": folder_path }),
        })?;
        let panel_res: OpenPanelResult = serde_json::from_value(panel_out.data).map_err(|e| {
            CuaError::new(
                CuaErrorCode::InternalError,
                format!("open_panel_select_folder decode failed: {e}"),
            )
        })?;
        if !panel_res.ok || !panel_res.sheet_dismissed {
            return Err(CuaError::new(
                CuaErrorCode::ElementUnavailable,
                format!("NSOpenPanel did not confirm selection for `{folder_path}`"),
            ));
        }
        Ok(panel_res)
    };

    if use_open_panel {
        // Switch app into folder-capable mode (e.g. Gemini Chat -> Task) if Folders button isn't visible yet.
        let initial_folder_btn = find_ax_element_by_keywords(&before.nodes, spec.attach_folder_keywords, true);
        if initial_folder_btn.is_none() {
            if let Some(mode_btn) = find_folder_mode_trigger(&before.nodes, spec) {
                let mode_id = mode_btn.element_id.clone();
                if click_or_invoke(engine, &handle, &mode_id).is_ok() {
                    switched_mode = true;
                    thread::sleep(Duration::from_millis(PANEL_SETTLE_MS + 100));
                    before = fetch_ax_tree(engine, &handle, window_id)?;
                }
            }
        }

        let attach_el = find_ax_element_by_keywords(&before.nodes, spec.attach_folder_keywords, true)
            .map(|n| n.element_id.clone())
            .or_else(|| try_resolve_via_flywheel(&before, "attach_folder", None, flywheel_decide));
        let mut last_panel_err: Option<CuaError> = None;

        if let Some(el_id) = attach_el {
            // Try direct click/invoke -> NSOpenPanel (works when button directly opens panel).
            click_or_invoke(engine, &handle, &el_id)?;
            thread::sleep(Duration::from_millis(PANEL_SETTLE_MS));
            match try_open_panel(engine, &handle, &folder_path) {
                Ok(_) => {
                    ran_open_panel = true;
                }
                Err(first_err) => {
                    // Check if clicking the Folders button opened an AXMenu (e.g. Gemini `Folders -> Add new folder…`).
                    if let Ok(menu_tree) = fetch_ax_tree_with_options(engine, &handle, window_id, true) {
                        if let Some(item) = find_attach_menu_item(&menu_tree.nodes, spec, Some(&folder_path)) {
                            used_nested_menu = true;
                            let is_recent_exact = item
                                .value
                                .as_deref()
                                .map(|v| v.trim().trim_end_matches('/').eq(folder_path.trim().trim_end_matches('/')))
                                .unwrap_or(false);
                            let item_id = item.element_id.clone();
                            click_or_invoke(engine, &handle, &item_id)?;
                            thread::sleep(Duration::from_millis(PANEL_SETTLE_MS + 150));
                            if is_recent_exact {
                                ran_open_panel = true;
                            } else {
                                match try_open_panel(engine, &handle, &folder_path) {
                                    Ok(_) => {
                                        ran_open_panel = true;
                                    }
                                    Err(e) => {
                                        last_panel_err = Some(e);
                                    }
                                }
                            }
                        } else {
                            // Re-try system click on refreshed Folders/attach button if menu didn't open yet.
                            let fresh_el = find_ax_element_by_keywords(&menu_tree.nodes, spec.attach_folder_keywords, true)
                                .map(|n| n.element_id.clone());
                            if let Some(fid) = fresh_el {
                                if click_system_input(engine, &handle, &fid).is_ok() {
                                    thread::sleep(Duration::from_millis(PANEL_SETTLE_MS + 100));
                                    if try_open_panel(engine, &handle, &folder_path).is_ok() {
                                        ran_open_panel = true;
                                    } else if let Ok(mt2) = fetch_ax_tree_with_options(engine, &handle, window_id, true) {
                                        if let Some(item2) = find_attach_menu_item(&mt2.nodes, spec, Some(&folder_path)) {
                                            used_nested_menu = true;
                                            let is_recent_exact = item2
                                                .value
                                                .as_deref()
                                                .map(|v| v.trim().trim_end_matches('/').eq(folder_path.trim().trim_end_matches('/')))
                                                .unwrap_or(false);
                                            let item_id2 = item2.element_id.clone();
                                            click_or_invoke(engine, &handle, &item_id2)?;
                                            thread::sleep(Duration::from_millis(PANEL_SETTLE_MS + 150));
                                            if is_recent_exact {
                                                ran_open_panel = true;
                                            } else {
                                                match try_open_panel(engine, &handle, &folder_path) {
                                                    Ok(_) => { ran_open_panel = true; }
                                                    Err(e) => { last_panel_err = Some(e); }
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                            if !ran_open_panel && last_panel_err.is_none() {
                                last_panel_err = Some(first_err);
                            }
                        }
                    } else {
                        last_panel_err = Some(first_err);
                    }
                    if !ran_open_panel {
                        dismiss_open_menu(engine, &handle);
                    }
                }
            }
        }

        if !ran_open_panel {
            if let Ok(fresh_before) = fetch_ax_tree(engine, &handle, window_id) {
                if let Some(menu_btn) = find_attach_menu_trigger(&fresh_before.nodes, spec) {
                    let menu_id = menu_btn.element_id.clone();
                    used_nested_menu = true;
                    let _ = click_system_input(engine, &handle, &menu_id)
                        .or_else(|_| click_or_invoke(engine, &handle, &menu_id));
                    thread::sleep(Duration::from_millis(UI_SETTLE_MS + 100));
                    let menu_tree = fetch_ax_tree_with_options(engine, &handle, window_id, true)?;
                    if let Some(item) = find_attach_menu_item(&menu_tree.nodes, spec, Some(&folder_path)) {
                        let is_recent_exact = item
                            .value
                            .as_deref()
                            .map(|v| v.trim().trim_end_matches('/').eq(folder_path.trim().trim_end_matches('/')))
                            .unwrap_or(false);
                        let item_id = item.element_id.clone();
                        click_or_invoke(engine, &handle, &item_id)?;
                        thread::sleep(Duration::from_millis(PANEL_SETTLE_MS + 150));
                        if is_recent_exact {
                            ran_open_panel = true;
                        } else {
                            match try_open_panel(engine, &handle, &folder_path) {
                                Ok(_) => {
                                    ran_open_panel = true;
                                }
                                Err(e) => {
                                    last_panel_err = Some(e);
                                }
                            }
                        }
                    }
                    if !ran_open_panel {
                        dismiss_open_menu(engine, &handle);
                    }
                }
            }
        }

        if !ran_open_panel {
            if method_arg == "auto" && !spec.folder_tool_prefix.is_empty() && last_panel_err.is_none() {
                fallback_used = true;
                method_used = "prompt_tool";
            } else if let Some(err) = last_panel_err {
                return Err(err);
            } else {
                return Err(CuaError::new(
                    CuaErrorCode::ElementUnavailable,
                    format!("Could not locate attach-folder control for `{}`", spec.bundle_id),
                ));
            }
        }
    }

    if method_used == "prompt_tool" {
        if spec.folder_tool_prefix.is_empty() {
            return Err(CuaError::new(
                CuaErrorCode::UnsupportedPlatform,
                format!("App `{}` has no prompt_tool prefix configured", spec.bundle_id),
            ));
        }
        // Re-fetch fresh snapshot so we never use stale elementIds after menu probing.
        let fresh = fetch_ax_tree(engine, &handle, window_id)?;
        let obs = classify_ai_turn_state(&fresh, None, None, 0, spec);
        let tool_prompt = format!("{} {}", spec.folder_tool_prefix, folder_path);
        paste_and_submit(
            engine,
            &handle,
            window_id,
            obs.composer_element_id.as_deref(),
            obs.send_element_id.as_deref(),
            &tool_prompt,
            false,
            spec,
        )?;
        thread::sleep(Duration::from_millis(PANEL_SETTLE_MS));
    }

    let mut confirmed_folder_access = false;
    if ran_open_panel {
        thread::sleep(Duration::from_millis(350));
        confirmed_folder_access = confirm_folder_access_if_present(engine, &handle, window_id, &folder_path);
    }

    let after = fetch_ax_tree(engine, &handle, window_id)?;
    let (badge, verified_by) = match has_badge_in_ax(&after, &folder_path) {
        Some(b) => (Some(b), "ax"),
        None => match capture_ocr_for_window(engine, &handle, window_id)
            .and_then(|ocr| has_badge_in_ocr(&ocr, &folder_path))
        {
            Some(b) => (Some(b), "ocr"),
            None => (None, "none"),
        },
    };
    let verified = badge.is_some();
    let delta = diff_ax_trees(&before, &after);

    Ok(json!({
        "ok": verified,
        "app": app_selector,
        "bundleId": spec.bundle_id,
        "windowId": window_id,
        "folderPath": folder_path,
        "methodUsed": method_used,
        "switchedMode": switched_mode,
        "usedNestedMenu": used_nested_menu,
        "fallbackUsed": fallback_used,
        "ranOpenPanel": ran_open_panel,
        "confirmedFolderAccess": confirmed_folder_access,
        "verified": verified,
        "verifiedBy": verified_by,
        "folderBadge": badge,
        "axDelta": delta,
    }))
}

pub fn handle_ai_op_with_env<B: PlatformBackend>(
    op: &str,
    args: &Value,
    engine: &mut CuaEngine<B>,
    flywheel_decide: &dyn Fn(&Value) -> Result<Value, String>,
    agy_env: &AntigravityEnv,
) -> Result<Value, CuaError> {
    let spec = appsdk_table_engine::find_rule(AI_OP_DISPATCH_TABLE, |r| r.wire == op)
        .map_err(|code| CuaError::new(CuaErrorCode::InternalError, format!("AI op table error: {code}")))?
        .ok_or_else(|| CuaError::new(CuaErrorCode::UnknownOp, format!("Unknown AI op `{op}`")))?;
    match spec.kind {
        AiOpKind::NewTopic => handle_new_topic(args, engine, flywheel_decide, agy_env),
        AiOpKind::AskTurn => handle_ask_turn(args, engine, flywheel_decide),
        AiOpKind::AnswerChoice => handle_answer_choice(args, engine, flywheel_decide),
        AiOpKind::AttachFolder => handle_attach_folder(args, engine, flywheel_decide),
    }
}

pub fn handle_ai_op<B: PlatformBackend>(
    op: &str,
    args: &Value,
    engine: &mut CuaEngine<B>,
    flywheel_decide: &dyn Fn(&Value) -> Result<Value, String>,
) -> Result<Value, CuaError> {
    let env = AntigravityEnv::from_process_env();
    handle_ai_op_with_env(op, args, engine, flywheel_decide, &env)
}

// --- Cross-agent session registration, lookup, status & verified delivery ---

fn sidebar_cutoff_x(tree: &AxTreeResult, spec: &AiAppSpec) -> Option<f64> {
    find_composer(&tree.nodes, spec)
        .and_then(|n| n.bounds.as_ref().map(|b| b.x - 8.0))
}

fn is_sidebar_session_node(node: &AxNode, cutoff_x: Option<f64>, spec: &AiAppSpec) -> bool {
    let id = node.identifier.as_deref().unwrap_or("");
    if !spec.session_item_id_prefix.is_empty() && id.starts_with(spec.session_item_id_prefix) {
        return true;
    }
    if !matches!(
        node.role.as_str(),
        "AXButton" | "AXLink" | "AXRow" | "AXCell" | "AXMenuItem" | "AXStaticText"
    ) {
        return false;
    }
    match (cutoff_x, node.bounds.as_ref()) {
        (Some(cx), Some(b)) => b.x < cx && !node_visible_label(node).trim().is_empty(),
        _ => false,
    }
}

fn session_label_matches(candidate: &str, target: &str, match_mode: &str) -> bool {
    let cand_norm = normalize_ws_lower(candidate);
    let target_norm = normalize_ws_lower(target);
    if cand_norm.is_empty() || target_norm.is_empty() {
        return false;
    }
    if cand_norm == target_norm {
        return true;
    }
    if match_mode == "contains" {
        cand_norm.contains(&target_norm)
    } else {
        false
    }
}

pub fn detect_active_session(tree: &AxTreeResult, spec: &AiAppSpec) -> Option<(String, Option<String>)> {
    let cutoff_x = sidebar_cutoff_x(tree, spec);
    // Priority 1: selected sidebar item matching app id prefix or left of composer.
    for node in &tree.nodes {
        if node.selected == Some(true) && is_sidebar_session_node(node, cutoff_x, spec) {
            let label = node_visible_label(node);
            if !label.trim().is_empty() {
                return Some((label, node.identifier.clone()));
            }
        }
    }
    // Priority 2: top main-pane AXHeading / non-generic header text.
    let mut headings: Vec<(&AxNode, f64)> = tree
        .nodes
        .iter()
        .filter(|n| {
            matches!(n.role.as_str(), "AXHeading" | "AXStaticText")
                && match (cutoff_x, n.bounds.as_ref()) {
                    (Some(cx), Some(b)) => b.x >= cx && b.y < 140.0,
                    _ => n.role == "AXHeading",
                }
        })
        .filter_map(|n| {
            let label = node_visible_label(n);
            let t = label.trim();
            if t.is_empty() || t.eq_ignore_ascii_case(spec.display_name) || t.len() < 2 || t.len() > 120 {
                None
            } else {
                Some((n, n.bounds.as_ref().map(|b| b.y).unwrap_or(999.0)))
            }
        })
        .collect();
    headings.sort_by(|a, b| a.1.total_cmp(&b.1));
    headings
        .first()
        .map(|(n, _)| (node_visible_label(n), n.identifier.clone()))
}

fn find_sidebar_session_matches<'a>(
    tree: &'a AxTreeResult,
    route: &SessionRouteRecord,
    spec: &AiAppSpec,
) -> Vec<&'a AxNode> {
    if let Some(ref target_id) = route.sidebar_element_id {
        let exact_id: Vec<&AxNode> = tree
            .nodes
            .iter()
            .filter(|n| n.identifier.as_deref() == Some(target_id.as_str()))
            .collect();
        if !exact_id.is_empty() {
            return exact_id;
        }
    }
    let cutoff_x = sidebar_cutoff_x(tree, spec);
    let mut exact = Vec::new();
    let mut partial = Vec::new();
    let target_norm = normalize_ws_lower(&route.session_title);
    for node in &tree.nodes {
        if !is_sidebar_session_node(node, cutoff_x, spec) {
            continue;
        }
        let label = node_visible_label(node);
        let cand_norm = normalize_ws_lower(&label);
        if cand_norm.is_empty() {
            continue;
        }
        if cand_norm == target_norm {
            exact.push(node);
        } else if route.match_mode == "contains" && cand_norm.contains(&target_norm) {
            partial.push(node);
        }
    }
    if !exact.is_empty() {
        exact
    } else {
        partial
    }
}

fn verify_active_session(
    tree: &AxTreeResult,
    route: &SessionRouteRecord,
    spec: &AiAppSpec,
) -> bool {
    let cutoff_x = sidebar_cutoff_x(tree, spec);
    // Strict check 1: selected sidebar row matches sidebar_element_id or session_title.
    for node in &tree.nodes {
        if node.selected == Some(true) && is_sidebar_session_node(node, cutoff_x, spec) {
            if let Some(ref sid) = route.sidebar_element_id {
                if node.identifier.as_deref() == Some(sid.as_str()) {
                    return true;
                }
            }
            if session_label_matches(&node_visible_label(node), &route.session_title, &route.match_mode) {
                return true;
            }
        }
    }
    // Strict check 2: main-pane heading/top title matches session_title.
    for node in &tree.nodes {
        if !matches!(node.role.as_str(), "AXHeading" | "AXStaticText") {
            continue;
        }
        let in_main_header = match (cutoff_x, node.bounds.as_ref()) {
            (Some(cx), Some(b)) => b.x >= cx && b.y < 160.0,
            _ => node.role == "AXHeading",
        };
        if in_main_header
            && session_label_matches(&node_visible_label(node), &route.session_title, &route.match_mode)
        {
            return true;
        }
    }
    false
}

fn find_search_trigger<'a>(nodes: &'a [AxNode], spec: &AiAppSpec) -> Option<&'a AxNode> {
    for kw in spec.session_search_keywords {
        if let Some(hit) = nodes.iter().find(|n| {
            is_enabled(n)
                && matches!(n.role.as_str(), "AXButton" | "AXLink" | "AXMenuItem")
                && (n.identifier.as_deref().is_some_and(|id| id.eq_ignore_ascii_case(kw))
                    || normalize_ws_lower(&node_label(n)) == normalize_ws_lower(kw))
        }) {
            return Some(hit);
        }
    }
    for kw in spec.session_search_keywords {
        if let Some(hit) = nodes.iter().find(|n| {
            is_enabled(n)
                && matches!(n.role.as_str(), "AXButton" | "AXLink" | "AXMenuItem")
                && matches_any_keyword(&node_label(n), &[*kw])
        }) {
            return Some(hit);
        }
    }
    None
}

fn find_project_filter_field<'a>(
    nodes: &'a [AxNode],
    project: &str,
    spec: &AiAppSpec,
) -> Option<&'a AxNode> {
    if spec.project_filter_prefix.is_empty() {
        return None;
    }
    let prefix = normalize_ws_lower(spec.project_filter_prefix);
    let proj_norm = normalize_ws_lower(project);
    nodes.iter().find(|n| {
        is_enabled(n)
            && is_input_role(n)
            && {
                let lbl = normalize_ws_lower(&node_label(n));
                lbl.contains(&prefix) && lbl.contains(&proj_norm)
            }
    })
}

fn find_search_input_field<'a>(
    nodes: &'a [AxNode],
    spec: &AiAppSpec,
    prior_composer_id: Option<&str>,
) -> Option<&'a AxNode> {
    // Prefer explicit AXSearchField first, then focused/non-composer text field.
    nodes
        .iter()
        .find(|n| is_enabled(n) && n.role == "AXSearchField")
        .or_else(|| {
            nodes.iter().find(|n| {
                is_enabled(n)
                    && is_input_role(n)
                    && n.element_id.as_str() != prior_composer_id.unwrap_or("")
                    && (n.focused == Some(true)
                        || matches_any_keyword(&node_label(n), spec.session_search_keywords))
            })
        })
}

fn find_search_result_matches<'a>(
    tree: &'a AxTreeResult,
    route: &SessionRouteRecord,
    search_field_id: &str,
) -> Vec<&'a AxNode> {
    let target_norm = normalize_ws_lower(&route.session_title);
    let mut exact = Vec::new();
    let mut partial = Vec::new();
    for node in &tree.nodes {
        if node.element_id == search_field_id || is_input_role(node) {
            continue;
        }
        if !matches!(
            node.role.as_str(),
            "AXButton" | "AXLink" | "AXRow" | "AXCell" | "AXMenuItem" | "AXStaticText"
        ) {
            continue;
        }
        let label = node_visible_label(node);
        let cand_norm = normalize_ws_lower(&label);
        if cand_norm.is_empty() {
            continue;
        }
        if cand_norm == target_norm {
            exact.push(node);
        } else if route.match_mode == "contains" && cand_norm.contains(&target_norm) {
            partial.push(node);
        }
    }
    if !exact.is_empty() {
        exact
    } else {
        partial
    }
}

fn click_session_candidate<B: PlatformBackend>(
    engine: &mut CuaEngine<B>,
    app_handle: &str,
    element_id: &str,
) -> Result<(), CuaError> {
    if click_or_invoke(engine, app_handle, element_id).is_ok() {
        Ok(())
    } else {
        click_system_input(engine, app_handle, element_id)
    }
}

fn locate_and_focus_session<B: PlatformBackend>(
    engine: &mut CuaEngine<B>,
    app_handle: &str,
    window_id: Option<u32>,
    route: &SessionRouteRecord,
    spec: &AiAppSpec,
) -> Result<(String, AxTreeResult), CuaError> {
    let tree = fetch_ax_tree(engine, app_handle, window_id)?;
    // Stage 1: already active.
    if verify_active_session(&tree, route, spec) {
        return Ok(("already_active".to_string(), tree));
    }

    // Stage 2: direct click in visible sidebar.
    let sidebar_matches = find_sidebar_session_matches(&tree, route, spec);
    if sidebar_matches.len() > 1 {
        return Err(CuaError::new(
            CuaErrorCode::InvalidArgument,
            format!(
                "SESSION_AMBIGUOUS: {} sidebar sessions match `{}` in {}",
                sidebar_matches.len(),
                route.session_title,
                spec.display_name
            ),
        ));
    }
    if let Some(hit) = sidebar_matches.first() {
        let eid = hit.element_id.clone();
        click_session_candidate(engine, app_handle, &eid)?;
        thread::sleep(Duration::from_millis(220));
        let after = fetch_ax_tree(engine, app_handle, window_id)?;
        if verify_active_session(&after, route, spec) {
            return Ok(("sidebar_click".to_string(), after));
        }
        return Err(CuaError::new(
            CuaErrorCode::ElementUnavailable,
            format!(
                "SESSION_FOCUS_UNVERIFIED: clicked `{}` in {} but active session did not match `{}`",
                eid, spec.display_name, route.session_title
            ),
        ));
    }

    // Stage 3: project filter or global sidebar search.
    let query = route
        .search_query
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&route.session_title);
    let prior_composer_id = find_composer(&tree.nodes, spec).map(|n| n.element_id.clone());

    let (search_field_id, after_query_tree) = if let Some(proj) = route.project.as_deref() {
        if let Some(pf) = find_project_filter_field(&tree.nodes, proj, spec) {
            let pf_id = pf.element_id.clone();
            click_system_input(engine, app_handle, &pf_id)?;
            thread::sleep(Duration::from_millis(120));
            engine.execute_op(OpRequest {
                op: "paste".to_string(),
                params: json!({ "appHandle": app_handle, "text": query }),
            })?;
            thread::sleep(Duration::from_millis(250));
            (pf_id, fetch_ax_tree(engine, app_handle, window_id)?)
        } else {
            run_global_search(engine, app_handle, window_id, &tree, query, spec, prior_composer_id.as_deref())?
        }
    } else {
        run_global_search(engine, app_handle, window_id, &tree, query, spec, prior_composer_id.as_deref())?
    };

    let result_matches = find_search_result_matches(&after_query_tree, route, &search_field_id);
    if result_matches.is_empty() {
        dismiss_open_menu(engine, app_handle);
        return Err(CuaError::new(
            CuaErrorCode::ElementUnavailable,
            format!(
                "SESSION_NOT_FOUND: no session matched `{}` (query `{query}`) in {}",
                route.session_title, spec.display_name
            ),
        ));
    }
    if result_matches.len() > 1 {
        dismiss_open_menu(engine, app_handle);
        return Err(CuaError::new(
            CuaErrorCode::InvalidArgument,
            format!(
                "SESSION_AMBIGUOUS: {} search results matched `{}` in {}",
                result_matches.len(),
                route.session_title,
                spec.display_name
            ),
        ));
    }

    let hit_id = result_matches[0].element_id.clone();
    click_session_candidate(engine, app_handle, &hit_id)?;
    thread::sleep(Duration::from_millis(250));
    let mut after = fetch_ax_tree(engine, app_handle, window_id)?;
    if find_search_input_field(&after.nodes, spec, prior_composer_id.as_deref()).is_some() {
        dismiss_open_menu(engine, app_handle);
        thread::sleep(Duration::from_millis(120));
        after = fetch_ax_tree(engine, app_handle, window_id)?;
    }
    if verify_active_session(&after, route, spec) {
        return Ok(("sidebar_search".to_string(), after));
    }
    Err(CuaError::new(
        CuaErrorCode::ElementUnavailable,
        format!(
            "SESSION_FOCUS_UNVERIFIED: selected search result `{hit_id}` in {} but active session did not match `{}`",
            spec.display_name, route.session_title
        ),
    ))
}

fn run_global_search<B: PlatformBackend>(
    engine: &mut CuaEngine<B>,
    app_handle: &str,
    window_id: Option<u32>,
    tree: &AxTreeResult,
    query: &str,
    spec: &AiAppSpec,
    prior_composer_id: Option<&str>,
) -> Result<(String, AxTreeResult), CuaError> {
    let trigger = find_search_trigger(&tree.nodes, spec).ok_or_else(|| {
        CuaError::new(
            CuaErrorCode::ElementUnavailable,
            format!(
                "SESSION_NOT_FOUND: neither sidebar row nor search button found in {}",
                spec.display_name
            ),
        )
    })?;
    let tid = trigger.element_id.clone();
    click_session_candidate(engine, app_handle, &tid)?;
    thread::sleep(Duration::from_millis(200));
    let search_tree = fetch_ax_tree(engine, app_handle, window_id)?;
    let field = find_search_input_field(&search_tree.nodes, spec, prior_composer_id).ok_or_else(|| {
        CuaError::new(
            CuaErrorCode::ElementUnavailable,
            format!(
                "SESSION_NOT_FOUND: search input did not appear after clicking `{tid}` in {}",
                spec.display_name
            ),
        )
    })?;
    let fid = field.element_id.clone();
    click_system_input(engine, app_handle, &fid)?;
    thread::sleep(Duration::from_millis(120));
    engine.execute_op(OpRequest {
        op: "paste".to_string(),
        params: json!({ "appHandle": app_handle, "text": query }),
    })?;
    thread::sleep(Duration::from_millis(300));
    Ok((fid, fetch_ax_tree(engine, app_handle, window_id)?))
}

fn now_epoch_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn resolve_registration_payload<B: PlatformBackend>(
    args: &Value,
    engine: &mut CuaEngine<B>,
    agy_env: &AntigravityEnv,
) -> Result<SessionRouteRecord, CuaError> {
    let app_selector = req_str(args, "app")?;
    let spec = resolve_ai_app(&app_selector).ok_or_else(|| {
        CuaError::invalid(format!(
            "Unsupported AI app `{app_selector}`; registered apps: {}",
            AI_APP_CAPABILITY_TABLE
                .iter()
                .map(|s| s.bundle_id)
                .collect::<Vec<_>>()
                .join(", ")
        ))
    })?;
    let match_mode = opt_str(args, "matchMode")
        .unwrap_or_else(|| "contains".to_string());
    if match_mode != "exact" && match_mode != "contains" {
        return Err(CuaError::invalid(format!(
            "Invalid matchMode `{match_mode}`; expected `exact` or `contains`"
        )));
    }
    let project = opt_str(args, "project");
    let explicit_title = opt_str(args, "sessionTitle")
        .or_else(|| opt_str(args, "title"));
    let mut conversation_id = opt_str(args, "conversationId");
    if conversation_id.is_none() && spec.native_topic_api == NativeTopicApi::AntigravityConversationService {
        conversation_id = std::env::var("ANTIGRAVITY_CONVERSATION_ID")
            .ok()
            .filter(|s| !s.trim().is_empty());
    }
    let mut sidebar_element_id = opt_str(args, "sidebarElementId");
    let mut session_title = explicit_title;

    // Antigravity native lookup when conversationId is provided and title is missing.
    if session_title.is_none()
        && spec.native_topic_api == NativeTopicApi::AntigravityConversationService
        && agy_env.is_native_available()
    {
        if let Some(ref cid) = conversation_id {
            if let Ok(resp) = antigravity_get_conversation(agy_env, cid) {
                let conv = resp.get("conversation").unwrap_or(&resp);
                let title = conv
                    .get("annotations")
                    .and_then(|a| a.get("title"))
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.trim().is_empty())
                    .or_else(|| {
                        conv.get("state")
                            .and_then(|st| st.get("summary"))
                            .and_then(|v| v.as_str())
                            .filter(|s| !s.trim().is_empty())
                    });
                if let Some(t) = title {
                    session_title = Some(t.to_string());
                }
            }
        }
    }

    // Live active capture when requested or when title is still missing.
    if opt_bool(args, "captureActive").unwrap_or(false) || session_title.is_none() {
        let (handle, _) = bind_ai_app(engine, spec.bundle_id)?;
        let window_id = resolve_main_window_id(engine, &handle);
        if let Ok(tree) = fetch_ax_tree(engine, &handle, window_id) {
            if let Some((captured_title, captured_id)) = detect_active_session(&tree, spec) {
                if session_title.is_none() {
                    session_title = Some(captured_title);
                }
                if sidebar_element_id.is_none() {
                    sidebar_element_id = captured_id;
                }
            }
        }
    }

    let final_title = session_title.ok_or_else(|| {
        CuaError::invalid(
            "Missing sessionTitle: provide `sessionTitle`, `conversationId` (Antigravity), or `captureActive: true` on a titled active session",
        )
    })?;
    let search_query = opt_str(args, "searchQuery").or_else(|| Some(final_title.clone()));
    let now = now_epoch_ms();
    let one_shot = opt_bool(args, "oneShot").unwrap_or(false);
    let ttl_sec = opt_u64(args, "ttlSec").unwrap_or(DEFAULT_SESSION_TTL_SEC);
    let expires_at_ms = if ttl_sec == 0 {
        None
    } else {
        Some(now.saturating_add((ttl_sec as i64).saturating_mul(1000)))
    };
    let session_id = opt_str(args, "id")
        .or_else(|| opt_str(args, "sessionId"))
        .unwrap_or_else(|| {
            let hash = short_id_hex(
                format!("{}|{}|{}", spec.bundle_id, final_title, now).as_bytes(),
            );
            format!("sess_{}", &hash[..10])
        });

    Ok(SessionRouteRecord {
        session_id,
        app_bundle_id: spec.bundle_id.to_string(),
        app_display_name: spec.display_name.to_string(),
        session_title: final_title,
        search_query,
        project,
        conversation_id,
        sidebar_element_id,
        match_mode,
        created_at_ms: now,
        updated_at_ms: now,
        one_shot,
        ttl_sec,
        expires_at_ms,
    })
}

pub fn handle_session_status<B: PlatformBackend>(
    route: &SessionRouteRecord,
    focus: bool,
    engine: &mut CuaEngine<B>,
    agy_env: &AntigravityEnv,
) -> Result<Value, CuaError> {
    let (handle, spec) = bind_ai_app(engine, &route.app_bundle_id)?;
    let window_id = resolve_main_window_id(engine, &handle);
    let (focus_method, tree) = if focus {
        let _ = ensure_frontmost(engine, &handle);
        let (fm, t) = locate_and_focus_session(engine, &handle, window_id, route, spec)?;
        (Some(fm), t)
    } else {
        (None, fetch_ax_tree(engine, &handle, window_id)?)
    };
    let active_matched = verify_active_session(&tree, route, spec);
    let baseline_reply = extract_reply_text_ax(
        &tree.nodes,
        find_composer(&tree.nodes, spec).map(|n| n.element_id.as_str()),
        spec,
    );
    let obs = classify_ai_turn_state(&tree, None, baseline_reply.as_deref(), 0, spec);
    let native_run_state = if spec.native_topic_api == NativeTopicApi::AntigravityConversationService
        && agy_env.is_native_available()
    {
        route.conversation_id.as_deref().and_then(|cid| {
            antigravity_get_conversation(agy_env, cid)
                .ok()
                .and_then(|v| {
                    v.get("conversation")
                        .unwrap_or(&v)
                        .get("state")
                        .and_then(|s| s.get("runState"))
                        .and_then(|r| r.as_str())
                        .map(str::to_string)
                })
        })
    } else {
        None
    };

    Ok(json!({
        "ok": true,
        "sessionId": route.session_id,
        "app": route.app_bundle_id,
        "appName": route.app_display_name,
        "sessionTitle": route.session_title,
        "activeSessionMatched": active_matched,
        "focusMethod": focus_method,
        "state": obs.state.as_str(),
        "composerEmpty": obs.composer_text.is_none(),
        "hasStop": obs.has_stop,
        "nativeRunState": native_run_state,
        "question": obs.question,
        "options": obs.options,
    }))
}

pub fn handle_deliver<B: PlatformBackend>(
    route: &SessionRouteRecord,
    args: &Value,
    engine: &mut CuaEngine<B>,
    _flywheel_decide: &dyn Fn(&Value) -> Result<Value, String>,
    agy_env: &AntigravityEnv,
) -> Result<Value, CuaError> {
    let message = opt_str(args, "message")
        .or_else(|| opt_str(args, "text"))
        .or_else(|| opt_str(args, "prompt"))
        .ok_or_else(|| CuaError::invalid("Missing required string param `message`"))?;
    let wait_idle_ms = opt_u64(args, "waitIdleMs").unwrap_or(30_000).min(300_000);
    let poll_ms = opt_u64(args, "pollMs")
        .unwrap_or(DEFAULT_POLL_MS)
        .clamp(MIN_POLL_MS, MAX_POLL_MS);
    let verify_timeout_ms = opt_u64(args, "verifyTimeoutMs")
        .unwrap_or(4_000)
        .clamp(200, 30_000);
    let wait_for_reply = opt_bool(args, "waitForReply").unwrap_or(false);
    let timeout_ms = opt_u64(args, "timeoutMs")
        .unwrap_or(DEFAULT_ASK_TIMEOUT_MS)
        .clamp(500, MAX_ASK_TIMEOUT_MS);
    let allow_overwrite = opt_bool(args, "allowOverwriteDraft").unwrap_or(false);

    let (handle, spec) = bind_ai_app(engine, &route.app_bundle_id)?;
    let _activated = ensure_frontmost(engine, &handle);
    let window_id = resolve_main_window_id(engine, &handle);

    // 1. Locate & strictly verify target session.
    let (focus_method, mut tree) = locate_and_focus_session(engine, &handle, window_id, route, spec)?;

    // 2. State gate: wait for idle if currently generating, reject if awaiting user or draft present.
    let idle_deadline = Instant::now() + Duration::from_millis(wait_idle_ms);
    let mut prev_idle_reply = extract_reply_text_ax(
        &tree.nodes,
        find_composer(&tree.nodes, spec).map(|n| n.element_id.as_str()),
        spec,
    );
    let mut obs = loop {
        let cur = classify_ai_turn_state(&tree, None, prev_idle_reply.as_deref(), 0, spec);
        prev_idle_reply = cur.reply_text.clone().or(prev_idle_reply);
        let agy_running = if spec.native_topic_api == NativeTopicApi::AntigravityConversationService
            && agy_env.is_native_available()
        {
            route.conversation_id.as_deref().and_then(|cid| {
                antigravity_get_conversation(agy_env, cid).ok().and_then(|v| {
                    v.get("conversation")
                        .unwrap_or(&v)
                        .get("state")
                        .and_then(|s| s.get("runState"))
                        .and_then(|r| r.as_str())
                        .map(|rs| rs == "RUN_STATE_RUNNING")
                })
            }).unwrap_or(false)
        } else {
            false
        };
        if (cur.state == AiTurnState::Generating || agy_running) && Instant::now() < idle_deadline {
            thread::sleep(Duration::from_millis(poll_ms));
            tree = fetch_ax_tree(engine, &handle, window_id)?;
            continue;
        }
        if cur.state == AiTurnState::Generating || agy_running {
            return Err(CuaError::new(
                CuaErrorCode::WindowChanged,
                format!(
                    "TARGET_BUSY_GENERATING: `{}` in {} is still generating after {}ms",
                    route.session_title, spec.display_name, wait_idle_ms
                ),
            ));
        }
        break cur;
    };

    if matches!(
        obs.state,
        AiTurnState::NeedsChoice | AiTurnState::NeedsInput | AiTurnState::NeedsApproval
    ) {
        return Err(CuaError::new(
            CuaErrorCode::WindowChanged,
            format!(
                "TARGET_AWAITING_USER: `{}` in {} is in state `{}` (question: {:?}, options: {})",
                route.session_title,
                spec.display_name,
                obs.state.as_str(),
                obs.question,
                obs.options.len()
            ),
        ));
    }

    if obs.composer_text.is_some() && !allow_overwrite {
        return Err(CuaError::new(
            CuaErrorCode::PermissionDenied,
            format!(
                "COMPOSER_NOT_EMPTY: unsent draft detected in `{}`; aborting delivery (set allowOverwriteDraft:true to override)",
                route.session_title
            ),
        ));
    }

    // 3. Snapshot pre-send state & submit.
    let pre_reply = extract_reply_text_ax(&tree.nodes, obs.composer_element_id.as_deref(), spec);
    let pre_node_count = tree.nodes.len();
    paste_and_submit(
        engine,
        &handle,
        window_id,
        obs.composer_element_id.as_deref(),
        obs.send_element_id.as_deref(),
        &message,
        allow_overwrite,
        spec,
    )?;

    // 4. Verify actual delivery (composer cleared AND echo/generating/ax_delta).
    let msg_prefix: String = normalize_ws_lower(&message).chars().take(16).collect();
    let verify_deadline = Instant::now() + Duration::from_millis(verify_timeout_ms);
    let mut verified_by: Option<&'static str> = None;
    let mut after_tree;
    loop {
        thread::sleep(Duration::from_millis(poll_ms.min(250)));
        after_tree = fetch_ax_tree(engine, &handle, window_id)?;
        obs = classify_ai_turn_state(&after_tree, None, pre_reply.as_deref(), 0, spec);
        let composer_empty = obs.composer_text.is_none();
        let after_main = extract_reply_text_ax(&after_tree.nodes, obs.composer_element_id.as_deref(), spec);
        let echoed = !msg_prefix.is_empty()
            && after_main
                .as_deref()
                .is_some_and(|t| normalize_ws_lower(t).contains(&msg_prefix));
        let generating = obs.has_stop || obs.state == AiTurnState::Generating;
        let ax_delta = after_main != pre_reply || after_tree.nodes.len() > pre_node_count;

        if composer_empty && echoed {
            verified_by = Some("message_echo");
            break;
        }
        if composer_empty && generating {
            verified_by = Some("state_generating");
            break;
        }
        if composer_empty && ax_delta {
            verified_by = Some("ax_delta");
            break;
        }
        if Instant::now() >= verify_deadline {
            break;
        }
    }

    let Some(verified_sig) = verified_by else {
        return Err(CuaError::new(
            CuaErrorCode::ElementUnavailable,
            format!(
                "DELIVERY_UNVERIFIED: submitted to `{}` in {} but composer did not clear with positive echo/generating/delta signal within {}ms",
                route.session_title, spec.display_name, verify_timeout_ms
            ),
        ));
    };

    let delivery_id = format!(
        "dlv_{}_{}",
        now_epoch_ms(),
        &short_id_hex(format!("{}|{}|{}", route.session_id, now_epoch_ms(), message.len()).as_bytes())[..8]
    );

    // 5. Optional synchronous wait for reply.
    let mut final_state = obs.state;
    let mut reply_text: Option<String> = None;
    let mut question = obs.question.clone();
    let mut options = obs.options.clone();
    if wait_for_reply {
        let reply_deadline = Instant::now() + Duration::from_millis(timeout_ms);
        let mut prev_text = extract_reply_text_ax(&after_tree.nodes, obs.composer_element_id.as_deref(), spec);
        let mut quiet_ticks = 0u32;
        let mut saw_generating = obs.has_stop || obs.state == AiTurnState::Generating;
        let mut completed_ticks = 0u32;
        while Instant::now() < reply_deadline {
            let reply_changed_from_pre = obs.reply_text.is_some() && obs.reply_text != pre_reply;
            if matches!(
                obs.state,
                AiTurnState::NeedsChoice
                    | AiTurnState::NeedsInput
                    | AiTurnState::NeedsApproval
                    | AiTurnState::Error
            ) {
                break;
            }
            if obs.state == AiTurnState::Completed
                && completed_ticks > 0
                && (reply_changed_from_pre || (saw_generating && !obs.has_stop && quiet_ticks >= MIN_QUIET_TICKS_FOR_COMPLETION))
            {
                break;
            }
            thread::sleep(Duration::from_millis(poll_ms));
            let t = fetch_ax_tree(engine, &handle, window_id)?;
            let probe = classify_ai_turn_state(&t, None, prev_text.as_deref(), quiet_ticks, spec);
            if probe.has_stop || probe.state == AiTurnState::Generating {
                saw_generating = true;
            }
            if !probe.has_stop && probe.reply_text.is_some() && probe.reply_text == prev_text {
                quiet_ticks = quiet_ticks.saturating_add(1);
            } else {
                quiet_ticks = 0;
            }
            obs = classify_ai_turn_state(&t, None, pre_reply.as_deref(), quiet_ticks, spec);
            prev_text = obs.reply_text.clone();
            final_state = obs.state;
            question = obs.question.clone();
            options = obs.options.clone();
            if final_state == AiTurnState::Completed {
                completed_ticks = completed_ticks.saturating_add(1);
            }
        }
        if final_state == AiTurnState::Completed {
            reply_text = extract_reply_delta(obs.reply_text.as_deref(), pre_reply.as_deref())
                .or_else(|| obs.reply_text.clone());
            if let Some(ref copy_id) = obs.copy_element_id {
                if let Some(copied) = extract_via_copy_button(engine, &handle, copy_id) {
                    reply_text = Some(copied);
                }
            }
        }
    }

    Ok(json!({
        "ok": true,
        "delivered": true,
        "deliveryId": delivery_id,
        "to": route.session_id,
        "app": route.app_bundle_id,
        "appName": route.app_display_name,
        "sessionTitle": route.session_title,
        "focusMethod": focus_method,
        "verifiedBy": verified_sig,
        "sessionStateAfter": final_state.as_str(),
        "replyText": reply_text,
        "question": question,
        "options": options,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cua::platform::{AxQueryOptions, CaptureOptions, ClickOptions, DragOptions};
    use crate::cua::types::{
        AppInfo, CuaConfig, InstalledAppInfo, MouseButton, ObservationQuality, OcrTextBox,
        PermissionFlags, ProcessIdentity, ScreenshotPayload, WindowInfo,
    };
    use std::io::{BufRead, BufReader};
    use std::net::TcpListener;
    use std::sync::{Arc, Mutex};

    fn make_node(
        id: &str,
        parent: Option<&str>,
        role: &str,
        title: Option<&str>,
        value: Option<&str>,
        bounds: Option<WindowBounds>,
    ) -> AxNode {
        AxNode {
            element_id: id.to_string(),
            parent_id: parent.map(str::to_string),
            depth: if parent.is_some() { 2 } else { 1 },
            role: role.to_string(),
            subrole: None,
            title: title.map(str::to_string),
            value: value.map(str::to_string),
            description: None,
            placeholder: None,
            identifier: None,
            enabled: Some(true),
            focused: None,
            selected: None,
            editable: Some(role == "AXTextArea" || role == "AXTextField"),
            bounds,
            actions: vec!["AXPress".to_string()],
        }
    }

    fn make_tree(nodes: Vec<AxNode>) -> AxTreeResult {
        AxTreeResult {
            snapshot_id: "s1".to_string(),
            window_id: Some(1),
            nodes,
            truncated: false,
            has_unreadable_elements: false,
            quality: ObservationQuality::default(),
        }
    }

    #[test]
    fn capability_table_covers_all_three_apps_without_branches() {
        let doubao = lookup_ai_app("com.work.pc.doubao").expect("doubao");
        assert!(doubao.needs_manual_ax);
        assert_eq!(doubao.native_topic_api, NativeTopicApi::Cua);
        assert!(!doubao.supports_attach_folder);

        let gemini = lookup_ai_app("com.google.GeminiMacOS").expect("gemini");
        assert!(!gemini.needs_manual_ax);
        assert_eq!(gemini.native_topic_api, NativeTopicApi::Cua);
        assert!(gemini.supports_attach_folder);
        assert_eq!(gemini.folder_method, FolderMethod::OpenPanel);

        let agy = lookup_ai_app("com.google.antigravity").expect("antigravity");
        assert!(agy.needs_manual_ax);
        assert_eq!(agy.native_topic_api, NativeTopicApi::AntigravityConversationService);
        assert!(agy.supports_attach_folder);

        assert_eq!(resolve_ai_app("豆包工作").map(|s| s.bundle_id), Some("com.work.pc.doubao"));
        assert_eq!(resolve_ai_app("gemini").map(|s| s.bundle_id), Some("com.google.GeminiMacOS"));
        assert_eq!(resolve_ai_app("agy").map(|s| s.bundle_id), Some("com.google.antigravity"));
        assert!(lookup_ai_app("com.unknown.app").is_none());
    }

    #[test]
    fn fsm_table_and_event_names_are_complete() {
        let all = [
            AiTurnState::Idle,
            AiTurnState::Generating,
            AiTurnState::Completed,
            AiTurnState::NeedsChoice,
            AiTurnState::NeedsInput,
            AiTurnState::NeedsApproval,
            AiTurnState::Error,
        ];
        for s in all {
            assert!(!s.as_str().is_empty());
            assert!(validate_ai_transition(s, s));
            assert!(event_name_for_state(s).starts_with("cua.ai."));
        }
        assert_eq!(event_name_for_state(AiTurnState::Completed), "cua.ai.completed");
        assert_eq!(event_name_for_state(AiTurnState::NeedsChoice), "cua.ai.needs_choice");
        assert_eq!(event_name_for_state(AiTurnState::NeedsInput), "cua.ai.needs_input");
        assert_eq!(event_name_for_state(AiTurnState::NeedsApproval), "cua.ai.needs_approval");
        assert_eq!(event_name_for_state(AiTurnState::Error), "cua.ai.error");
        assert!(state_needs_user_action(AiTurnState::NeedsChoice));
        assert!(state_needs_user_action(AiTurnState::NeedsApproval));
        assert!(!state_needs_user_action(AiTurnState::Generating));
    }

    #[test]
    fn classify_all_seven_states_and_3_signal_completion_gate() {
        let spec = lookup_ai_app("com.work.pc.doubao").expect("doubao");
        let agy = lookup_ai_app("com.google.antigravity").expect("agy");

        let idle_ax = make_tree(vec![
            make_node("e1", None, "AXTextArea", None, Some(""), Some(WindowBounds { x: 20.0, y: 600.0, width: 500.0, height: 60.0 })),
            make_node("e2", None, "AXStaticText", None, Some("Old answer"), Some(WindowBounds { x: 20.0, y: 120.0, width: 500.0, height: 40.0 })),
        ]);
        assert_eq!(
            classify_ai_turn_state(&idle_ax, None, Some("Old answer"), 5, spec).state,
            AiTurnState::Idle
        );

        let gen_stop_ax = make_tree(vec![
            make_node("e1", None, "AXButton", Some("停止生成"), None, None),
            make_node("e2", None, "AXStaticText", None, Some("Generating..."), None),
        ]);
        let g = classify_ai_turn_state(&gen_stop_ax, None, Some("Old"), 3, spec);
        assert_eq!(g.state, AiTurnState::Generating);
        assert!(g.has_stop);

        let growing_ax = make_tree(vec![
            make_node("e1", None, "AXStaticText", None, Some("Hello world, more text"), None),
        ]);
        let gr = classify_ai_turn_state(&growing_ax, None, Some("Hello"), 0, spec);
        assert_eq!(gr.state, AiTurnState::Generating);
        assert!(gr.reply_growing);

        let wait_quiesce = make_tree(vec![
            make_node("e1", None, "AXStaticText", None, Some("Final answer"), None),
            make_node("e2", None, "AXButton", Some("复制"), None, None),
        ]);
        assert_eq!(
            classify_ai_turn_state(&wait_quiesce, None, Some("Old answer"), 1, spec).state,
            AiTurnState::Generating
        );
        let done_boosted = classify_ai_turn_state(&wait_quiesce, None, Some("Old answer"), 2, spec);
        assert_eq!(done_boosted.state, AiTurnState::Completed);
        assert!(done_boosted.has_copy);
        assert!(done_boosted.confidence > 0.90);

        let done_plain_ax = make_tree(vec![
            make_node("e1", None, "AXStaticText", None, Some("Final answer"), None),
        ]);
        let done_plain = classify_ai_turn_state(&done_plain_ax, None, Some("Old answer"), 2, spec);
        assert_eq!(done_plain.state, AiTurnState::Completed);
        assert!(done_plain.confidence < done_boosted.confidence);

        let choice_ax = make_tree(vec![
            make_node("dlg", None, "AXGroup", Some("Choice card"), None, None),
            make_node("q1", Some("dlg"), "AXStaticText", None, Some("Which backend should we use?"), Some(WindowBounds { x: 20.0, y: 100.0, width: 400.0, height: 24.0 })),
            make_node("r1", Some("dlg"), "AXRadioButton", Some("1. Rust daemon (Recommended)"), None, Some(WindowBounds { x: 20.0, y: 130.0, width: 300.0, height: 24.0 })),
            make_node("r2", Some("dlg"), "AXRadioButton", Some("2. Node script"), None, Some(WindowBounds { x: 20.0, y: 160.0, width: 300.0, height: 24.0 })),
        ]);
        let ch = classify_ai_turn_state(&choice_ax, None, None, 0, agy);
        assert_eq!(ch.state, AiTurnState::NeedsChoice);
        assert_eq!(ch.question.as_deref(), Some("Which backend should we use?"));
        assert_eq!(ch.options.len(), 2);
        assert!(ch.options[0].recommended);
        assert_eq!(ch.options[0].option_id, "opt_1");
        assert_eq!(ch.options[0].label, "Rust daemon");
        assert_eq!(ch.options[1].element_id.as_deref(), Some("r2"));

        let approval_ax = make_tree(vec![
            make_node("d1", None, "AXDialog", Some("Command Approval"), None, None),
            make_node("q1", Some("d1"), "AXStaticText", None, Some("Allow running cargo test?"), Some(WindowBounds { x: 20.0, y: 100.0, width: 320.0, height: 24.0 })),
            make_node("b1", Some("d1"), "AXButton", Some("Proceed"), None, Some(WindowBounds { x: 20.0, y: 140.0, width: 90.0, height: 30.0 })),
            make_node("b2", Some("d1"), "AXButton", Some("Deny"), None, Some(WindowBounds { x: 120.0, y: 140.0, width: 90.0, height: 30.0 })),
        ]);
        let ap = classify_ai_turn_state(&approval_ax, None, None, 0, agy);
        assert_eq!(ap.state, AiTurnState::NeedsApproval);
        assert_eq!(ap.options.len(), 2);
        assert_eq!(ap.question.as_deref(), Some("Allow running cargo test?"));

        let input_ax = make_tree(vec![
            make_node("c1", None, "AXTextArea", None, Some(""), Some(WindowBounds { x: 20.0, y: 700.0, width: 400.0, height: 50.0 })),
            make_node("s1", None, "AXSheet", Some("Details"), None, None),
            make_node("sq", Some("s1"), "AXStaticText", None, Some("Enter project name:"), None),
            make_node("si", Some("s1"), "AXTextField", None, Some(""), None),
        ]);
        let inp = classify_ai_turn_state(&input_ax, None, None, 0, agy);
        assert_eq!(inp.state, AiTurnState::NeedsInput);
        assert_eq!(inp.question.as_deref(), Some("Enter project name:"));

        let err_ax = make_tree(vec![
            make_node("e1", None, "AXStaticText", None, Some("请求失败：网络错误，请稍后重试"), None),
        ]);
        let er = classify_ai_turn_state(&err_ax, None, Some("Old"), 2, spec);
        assert_eq!(er.state, AiTurnState::Error);
        assert!(er.error_message.unwrap_or_default().contains("网络错误"));
    }

    #[test]
    fn ocr_choice_card_extraction_and_markdown_list_guard() {
        let spec = lookup_ai_app("com.work.pc.doubao").expect("doubao");
        let empty_ax = make_tree(vec![]);
        let ocr_choice = OcrResult {
            image_width: 800,
            image_height: 600,
            boxes: vec![
                OcrTextBox { text: "请选择接下来的方案：".to_string(), bounds: WindowBounds { x: 40.0, y: 100.0, width: 320.0, height: 24.0 }, confidence: 0.99 },
                OcrTextBox { text: "1. 保持表驱动（推荐）".to_string(), bounds: WindowBounds { x: 40.0, y: 140.0, width: 300.0, height: 24.0 }, confidence: 0.98 },
                OcrTextBox { text: "2. 暂缓修改".to_string(), bounds: WindowBounds { x: 40.0, y: 180.0, width: 200.0, height: 24.0 }, confidence: 0.97 },
            ],
        };
        let obs = classify_ai_turn_state(&empty_ax, Some(&ocr_choice), None, 0, spec);
        assert_eq!(obs.state, AiTurnState::NeedsChoice);
        assert_eq!(obs.source, "ocr");
        assert_eq!(obs.options.len(), 2);
        assert!(obs.options[0].recommended);
        assert_eq!(obs.options[0].label, "保持表驱动");

        let streaming_ax = make_tree(vec![
            make_node("s", None, "AXButton", Some("Stop"), None, None),
        ]);
        let plain_list_ocr = OcrResult {
            image_width: 800,
            image_height: 600,
            boxes: vec![
                OcrTextBox { text: "Here are steps:".to_string(), bounds: WindowBounds { x: 40.0, y: 100.0, width: 200.0, height: 20.0 }, confidence: 0.98 },
                OcrTextBox { text: "1. Read file".to_string(), bounds: WindowBounds { x: 40.0, y: 130.0, width: 200.0, height: 20.0 }, confidence: 0.98 },
                OcrTextBox { text: "2. Run test".to_string(), bounds: WindowBounds { x: 40.0, y: 160.0, width: 200.0, height: 20.0 }, confidence: 0.98 },
            ],
        };
        let obs_stream = classify_ai_turn_state(&streaming_ax, Some(&plain_list_ocr), None, 0, spec);
        assert_eq!(obs_stream.state, AiTurnState::Generating);
    }

    #[derive(Clone)]
    struct MockAiBackend {
        bundle_id: String,
        trees: Arc<Mutex<Vec<AxTreeResult>>>,
        actions: Arc<Mutex<Vec<String>>>,
    }

    impl MockAiBackend {
        fn new(bundle_id: &str, trees: Vec<AxTreeResult>) -> Self {
            Self {
                bundle_id: bundle_id.to_string(),
                trees: Arc::new(Mutex::new(trees)),
                actions: Arc::new(Mutex::new(Vec::new())),
            }
        }

        fn log(&self, s: impl Into<String>) {
            self.actions.lock().expect("lock").push(s.into());
        }
    }

    impl PlatformBackend for MockAiBackend {
        fn platform_name(&self) -> &'static str { "mock" }
        fn permission_flags(&self) -> PermissionFlags {
            PermissionFlags { accessibility: true, screen_recording: true }
        }
        fn session_locked(&self) -> bool { false }
        fn frontmost_pid(&self) -> Option<i32> { Some(4242) }
        fn list_running_apps(&self) -> Result<Vec<AppInfo>, CuaError> {
            Ok(vec![AppInfo {
                pid: 4242,
                name: Some("MockAI".to_string()),
                bundle_id: Some(self.bundle_id.clone()),
                bundle_path: Some("/Applications/MockAI.app".to_string()),
                executable_path: Some("/Applications/MockAI.app/Contents/MacOS/MockAI".to_string()),
                regular: true,
                frontmost: true,
            }])
        }
        fn find_installed_apps(&self, _q: &str, _m: usize) -> Result<Vec<InstalledAppInfo>, CuaError> {
            Ok(Vec::new())
        }
        fn process_identity(&self, pid: i32) -> Result<(ProcessIdentity, Option<String>), CuaError> {
            Ok((
                ProcessIdentity { pid, started_secs: 100, started_usecs: 0 },
                Some("/Applications/MockAI.app/Contents/MacOS/MockAI".to_string()),
            ))
        }
        fn activate_app(&self, _pid: i32) -> Result<(), CuaError> { Ok(()) }
        fn unhide_app(&self, _pid: i32) -> Result<(), CuaError> { Ok(()) }
        fn launch_app(&self, _p: &str, _a: bool, _t: i32) -> Result<i32, CuaError> { Ok(4242) }
        fn list_windows(&self, _pid: i32, _o: bool) -> Result<Vec<WindowInfo>, CuaError> {
            Ok(vec![WindowInfo {
                window_id: 1,
                owner_pid: 4242,
                title: Some("MockAI".to_string()),
                bounds: WindowBounds { x: 0.0, y: 0.0, width: 1000.0, height: 800.0 },
                layer: 0,
                on_screen: true,
            }])
        }
        fn owned_window(&self, _pid: i32, window_id: u32) -> Result<WindowInfo, CuaError> {
            Ok(WindowInfo {
                window_id,
                owner_pid: 4242,
                title: Some("MockAI".to_string()),
                bounds: WindowBounds { x: 0.0, y: 0.0, width: 1000.0, height: 800.0 },
                layer: 0,
                on_screen: true,
            })
        }
        fn show_window(&self, _pid: i32, _w: Option<u32>) -> Result<Option<u32>, CuaError> { Ok(Some(1)) }
        fn ax_tree(&self, _h: &str, _p: i32, _o: &AxQueryOptions, _c: &CuaConfig) -> Result<AxTreeResult, CuaError> {
            let mut guard = self.trees.lock().expect("lock");
            if guard.len() > 1 {
                Ok(guard.remove(0))
            } else {
                Ok(guard[0].clone())
            }
        }
        fn clear_ax_snapshot(&self, _h: &str) {}
        fn ax_element_bounds(&self, _h: &str, _e: &str) -> Result<Option<WindowBounds>, CuaError> {
            Ok(Some(WindowBounds { x: 10.0, y: 10.0, width: 100.0, height: 30.0 }))
        }
        fn ax_enclosing_window_bounds(&self, _h: &str, _p: i32, _e: &str) -> Result<(Option<u32>, Option<WindowBounds>), CuaError> {
            Ok((Some(1), Some(WindowBounds { x: 0.0, y: 0.0, width: 1000.0, height: 800.0 })))
        }
        fn ax_window_bounds(&self, _p: i32, _w: u32, _c: &CuaConfig) -> Result<Option<WindowBounds>, CuaError> {
            Ok(Some(WindowBounds { x: 0.0, y: 0.0, width: 1000.0, height: 800.0 }))
        }
        fn ax_list_actions(&self, _h: &str, _e: &str) -> Result<Vec<String>, CuaError> {
            Ok(vec!["AXPress".to_string()])
        }
        fn ax_perform_action(&self, _h: &str, e: &str, a: &str) -> Result<(), CuaError> {
            self.log(format!("action:{a}:{e}"));
            Ok(())
        }
        fn ax_invoke_default(&self, _h: &str, e: &str) -> Result<String, CuaError> {
            self.log(format!("invoke:{e}"));
            Ok("AXPress".to_string())
        }
        fn ax_set_value(&self, _h: &str, e: &str, v: &Value) -> Result<(), CuaError> {
            self.log(format!("set_value:{e}:{v}"));
            Ok(())
        }
        fn ax_select_text(&self, _h: &str, _e: &str, _t: Option<&str>, _s: Option<usize>, _l: Option<usize>) -> Result<(), CuaError> { Ok(()) }
        fn mouse_move(&self, _p: i32, _x: f64, _y: f64, _s: bool) -> Result<(), CuaError> { Ok(()) }
        fn mouse_click(&self, _p: i32, opts: &ClickOptions) -> Result<(), CuaError> {
            self.log(format!("click:{:.0},{:.0}", opts.x, opts.y));
            Ok(())
        }
        fn mouse_button_event(&self, _p: i32, _b: MouseButton, _x: f64, _y: f64, _d: bool, _s: bool) -> Result<(), CuaError> { Ok(()) }
        fn mouse_scroll(&self, _p: i32, _x: f64, _y: f64, _dx: i32, _dy: i32, _s: bool) -> Result<(), CuaError> { Ok(()) }
        fn mouse_drag(&self, _p: i32, _o: &DragOptions) -> Result<(), CuaError> { Ok(()) }
        fn type_text(&self, _p: i32, text: &str, _s: bool) -> Result<(), CuaError> {
            self.log(format!("type:{text}"));
            Ok(())
        }
        fn key_event(&self, _p: i32, keycode: u16, mods: u64, down: bool, _s: bool) -> Result<(), CuaError> {
            if down {
                self.log(format!("key:{keycode}:mods={mods}"));
            }
            Ok(())
        }
        fn paste_text(&self, _p: i32, text: &str, _c: &CuaConfig) -> Result<(), CuaError> {
            self.log(format!("paste:{text}"));
            Ok(())
        }
        fn capture_window_png(&self, _p: i32, _o: &CaptureOptions) -> Result<ScreenshotPayload, CuaError> {
            Err(CuaError::new(CuaErrorCode::UnsupportedPlatform, "mock no capture"))
        }
        fn ocr_png(&self, _png: &[u8], _wb: WindowBounds) -> Result<OcrResult, CuaError> {
            Err(CuaError::new(CuaErrorCode::UnsupportedPlatform, "mock no ocr"))
        }
        fn open_panel_select_folder(
            &self,
            _pid: i32,
            folder_path: &str,
            _cfg: &CuaConfig,
        ) -> Result<OpenPanelResult, CuaError> {
            self.log(format!("open_panel:{folder_path}"));
            Ok(OpenPanelResult {
                ok: true,
                folder_path: folder_path.to_string(),
                panel_role: Some("AXSheet".to_string()),
                sheet_dismissed: true,
                steps: vec!["cmd+shift+g".to_string(), "paste".to_string(), "return".to_string()],
            })
        }
    }

    fn mock_config() -> CuaConfig {
        CuaConfig {
            home_dir: std::env::temp_dir().join("nn-ai-apps-unit-test"),
            ..CuaConfig::default()
        }
    }

    fn no_nn_decide(_req: &Value) -> Result<Value, String> {
        Ok(json!({ "decision": "unknown" }))
    }

    #[test]
    fn ask_turn_blocks_non_empty_user_draft_fail_closed() {
        let backend = MockAiBackend::new(
            "com.work.pc.doubao",
            vec![make_tree(vec![
                make_node("comp", None, "AXTextArea", None, Some("user unsent draft"), Some(WindowBounds { x: 20.0, y: 650.0, width: 400.0, height: 60.0 })),
            ])],
        );
        let actions = backend.actions.clone();
        let mut engine = CuaEngine::new(backend, mock_config()).expect("engine");
        let err = handle_ai_op(
            "ai.ask_turn",
            &json!({ "app": "doubao", "prompt": "hello" }),
            &mut engine,
            &no_nn_decide,
        )
        .expect_err("must fail closed");
        assert_eq!(err.code, CuaErrorCode::PermissionDenied);
        assert!(err.message.contains("COMPOSER_NOT_EMPTY"));
        assert!(actions.lock().expect("lock").is_empty());
    }

    #[test]
    fn antigravity_new_topic_routes_native_http_when_env_present() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let addr = listener.local_addr().expect("addr");
        let captured = Arc::new(Mutex::new(String::new()));
        let captured_srv = captured.clone();
        let srv = thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept");
            let mut reader = BufReader::new(stream.try_clone().expect("clone"));
            let mut req_head = String::new();
            let mut content_len = 0usize;
            loop {
                let mut line = String::new();
                reader.read_line(&mut line).expect("read line");
                if line == "\r\n" || line.is_empty() {
                    break;
                }
                if line.to_lowercase().starts_with("content-length:") {
                    content_len = line.split(':').nth(1).unwrap_or("0").trim().parse().unwrap_or(0);
                }
                req_head.push_str(&line);
            }
            let mut body = vec![0u8; content_len];
            reader.read_exact(&mut body).expect("read body");
            *captured_srv.lock().expect("lock") = format!("{req_head}\n{}", String::from_utf8_lossy(&body));
            let resp_body = r#"{"conversation":{"id":"conv-123","runState":"RUN_STATE_RUNNING","annotations":{"title":"Demo"}}}"#;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                resp_body.len(),
                resp_body
            );
            stream.write_all(resp.as_bytes()).expect("write resp");
        });

        let backend = MockAiBackend::new("com.google.antigravity", vec![make_tree(vec![])]);
        let mut engine = CuaEngine::new(backend, mock_config()).expect("engine");
        let env = AntigravityEnv {
            ls_address: Some(addr.to_string()),
            csrf_token: Some("tok-xyz".to_string()),
            project_id: None,
        };
        let res = handle_ai_op_with_env(
            "ai.new_topic",
            &json!({ "app": "antigravity", "project": "proj-1", "title": "Demo", "model": "flash", "prompt": "Say OK" }),
            &mut engine,
            &no_nn_decide,
            &env,
        )
        .expect("native new_topic");
        srv.join().expect("join");
        assert_eq!(res["ok"], json!(true));
        assert_eq!(res["method"], json!("native_http"));
        assert_eq!(res["conversationId"], json!("conv-123"));
        assert_eq!(res["runState"], json!("RUN_STATE_RUNNING"));
        assert_eq!(res["conversation"]["id"], json!("conv-123"));
        let raw = captured.lock().expect("lock").clone();
        assert!(raw.contains("/product.v1.ConversationService/CreateConversation"));
        assert!(raw.contains("x-antigravity-csrf-token: tok-xyz"));
        assert!(raw.contains("Connect-Protocol-Version: 1"));
        assert!(raw.contains("\"projectId\":\"proj-1\""));
        assert!(raw.contains("\"prompt\":[{\"text\":\"Say OK\"}]"));
    }

    #[test]
    fn antigravity_new_topic_falls_back_to_cua_when_env_missing() {
        let backend = MockAiBackend::new(
            "com.google.antigravity",
            vec![
                make_tree(vec![
                    make_node("new_btn", None, "AXButton", Some("New Conversation"), None, None),
                    make_node("comp", None, "AXTextArea", None, Some("old text"), None),
                ]),
                make_tree(vec![
                    make_node("new_btn", None, "AXButton", Some("New Conversation"), None, None),
                    make_node("comp", None, "AXTextArea", None, Some("old text"), None),
                ]),
                make_tree(vec![
                    make_node("proj", None, "AXStaticText", None, Some("Project: alpha"), None),
                    make_node("comp", None, "AXTextArea", None, Some(""), None),
                ]),
            ],
        );
        let actions = backend.actions.clone();
        let mut engine = CuaEngine::new(backend, mock_config()).expect("engine");
        let empty_env = AntigravityEnv::default();
        let res = handle_ai_op_with_env(
            "ai.new_topic",
            &json!({ "app": "antigravity", "project": "alpha" }),
            &mut engine,
            &no_nn_decide,
            &empty_env,
        )
        .expect("cua fallback");
        assert_eq!(res["method"], json!("cua"));
        assert_eq!(res["composerEmpty"], json!(true));
        assert_eq!(res["projectVerified"], json!(true));
        assert!(actions.lock().expect("lock").iter().any(|a| a == "invoke:new_btn"));
    }

    #[test]
    fn attach_folder_verifies_badge_and_rejects_unsupported_app() {
        let doubao_backend = MockAiBackend::new("com.work.pc.doubao", vec![make_tree(vec![])]);
        let mut doubao_engine = CuaEngine::new(doubao_backend, mock_config()).expect("engine");
        let err = handle_ai_op(
            "ai.attach_folder",
            &json!({ "app": "doubao", "folderPath": "/tmp/demo" }),
            &mut doubao_engine,
            &no_nn_decide,
        )
        .expect_err("doubao unsupported");
        assert_eq!(err.code, CuaErrorCode::UnsupportedPlatform);

        let gemini_backend = MockAiBackend::new(
            "com.google.GeminiMacOS",
            vec![
                make_tree(vec![
                    make_node("att", None, "AXButton", Some("Add folder"), None, None),
                ]),
                make_tree(vec![
                    make_node("badge", None, "AXStaticText", None, Some("my-repo"), None),
                ]),
            ],
        );
        let actions = gemini_backend.actions.clone();
        let mut gemini_engine = CuaEngine::new(gemini_backend, mock_config()).expect("engine");
        let res = handle_ai_op(
            "ai.attach_folder",
            &json!({ "app": "gemini", "folderPath": "/Volumes/work/my-repo" }),
            &mut gemini_engine,
            &no_nn_decide,
        )
        .expect("attach folder");
        assert_eq!(res["ok"], json!(true));
        assert_eq!(res["verified"], json!(true));
        assert_eq!(res["methodUsed"], json!("open_panel"));
        let log = actions.lock().expect("lock").clone();
        assert!(log.iter().any(|a| a == "invoke:att"));
        assert!(log.iter().any(|a| a == "open_panel:/Volumes/work/my-repo"));
    }

    #[test]
    fn ask_turn_escalates_needs_choice_without_auto_click_then_answer_choice_executes() {
        let backend = MockAiBackend::new(
            "com.google.antigravity",
            vec![
                make_tree(vec![
                    make_node("comp", None, "AXTextArea", None, Some(""), Some(WindowBounds { x: 20.0, y: 700.0, width: 400.0, height: 50.0 })),
                    make_node("send", None, "AXButton", Some("Send"), None, Some(WindowBounds { x: 430.0, y: 700.0, width: 60.0, height: 40.0 })),
                ]),
                make_tree(vec![
                    make_node("comp", None, "AXTextArea", None, Some("plan it"), Some(WindowBounds { x: 20.0, y: 700.0, width: 400.0, height: 50.0 })),
                    make_node("send", None, "AXButton", Some("Send"), None, Some(WindowBounds { x: 430.0, y: 700.0, width: 60.0, height: 40.0 })),
                ]),
                make_tree(vec![
                    make_node("dlg", None, "AXGroup", Some("Choice"), None, None),
                    make_node("q", Some("dlg"), "AXStaticText", None, Some("Which strategy?"), Some(WindowBounds { x: 20.0, y: 100.0, width: 300.0, height: 24.0 })),
                    make_node("o1", Some("dlg"), "AXRadioButton", Some("1. Keep table (Recommended)"), None, Some(WindowBounds { x: 20.0, y: 130.0, width: 300.0, height: 24.0 })),
                    make_node("o2", Some("dlg"), "AXRadioButton", Some("2. Rewrite parser"), None, Some(WindowBounds { x: 20.0, y: 160.0, width: 300.0, height: 24.0 })),
                ]),
                make_tree(vec![
                    make_node("dlg", None, "AXGroup", Some("Choice"), None, None),
                    make_node("q", Some("dlg"), "AXStaticText", None, Some("Which strategy?"), Some(WindowBounds { x: 20.0, y: 100.0, width: 300.0, height: 24.0 })),
                    make_node("o1", Some("dlg"), "AXRadioButton", Some("1. Keep table (Recommended)"), None, Some(WindowBounds { x: 20.0, y: 130.0, width: 300.0, height: 24.0 })),
                    make_node("o2", Some("dlg"), "AXRadioButton", Some("2. Rewrite parser"), None, Some(WindowBounds { x: 20.0, y: 160.0, width: 300.0, height: 24.0 })),
                ]),
                make_tree(vec![
                    make_node("done", None, "AXStaticText", None, Some("Applying Keep table strategy."), None),
                ]),
            ],
        );
        let actions = backend.actions.clone();
        let mut engine = CuaEngine::new(backend, mock_config()).expect("engine");
        let ask = handle_ai_op(
            "ai.ask_turn",
            &json!({ "app": "antigravity", "prompt": "plan it", "pollMs": 50, "timeoutMs": 5000 }),
            &mut engine,
            &no_nn_decide,
        )
        .expect("ask_turn choice");
        assert_eq!(ask["state"], json!("needs_choice"));
        assert_eq!(ask["options"].as_array().expect("opts").len(), 2);
        let pre_log = actions.lock().expect("lock").clone();
        assert!(!pre_log.iter().any(|a| a.contains("o1") || a.contains("o2")));

        let ans = handle_ai_op(
            "ai.answer_choice",
            &json!({ "app": "antigravity", "optionId": "opt_1" }),
            &mut engine,
            &no_nn_decide,
        )
        .expect("answer_choice");
        assert_eq!(ans["ok"], json!(true));
        assert_eq!(ans["selectedOption"]["optionId"], json!("opt_1"));
        assert_eq!(ans["axDelta"]["progressed"], json!(true));
        assert!(actions.lock().expect("lock").iter().any(|a| a == "invoke:o1"));
    }

    #[test]
    fn new_topic_fails_closed_when_blank_session_not_confirmed() {
        let dirty_tree = make_tree(vec![
            make_node("new_btn", None, "AXButton", Some("新对话"), None, None),
            make_node("copy_btn", None, "AXButton", Some("复制"), None, None),
            make_node("old_reply", None, "AXStaticText", None, Some("Old assistant message"), None),
            make_node("comp", None, "AXTextArea", None, Some(""), None),
        ]);
        let backend = MockAiBackend::new("com.work.pc.doubao", vec![dirty_tree]);
        let actions = backend.actions.clone();
        let mut engine = CuaEngine::new(backend, mock_config()).expect("engine");
        let err = handle_ai_op(
            "ai.new_topic",
            &json!({ "app": "doubao" }),
            &mut engine,
            &no_nn_decide,
        )
        .expect_err("must fail closed when blank session is not confirmed");
        assert!(err.message.contains("BLANK_SESSION_NOT_CONFIRMED"));
        let log = actions.lock().expect("lock").clone();
        assert!(log.iter().any(|a| a == "invoke:new_btn"));
        assert!(log.iter().any(|a| a.starts_with("click:")));
        assert!(log.iter().any(|a| a.starts_with("key:45:")));
    }

    #[test]
    fn new_topic_uses_cmd_n_fallback_when_button_missing() {
        let backend = MockAiBackend::new(
            "com.google.GeminiMacOS",
            vec![
                make_tree(vec![
                    make_node("copy_btn", None, "AXButton", Some("Copy"), None, None),
                    make_node("old_reply", None, "AXStaticText", None, Some("Previous answer"), None),
                    make_node("comp", None, "AXTextArea", None, Some("unsent"), None),
                ]),
                make_tree(vec![
                    make_node("comp", None, "AXTextArea", None, Some(""), None),
                ]),
            ],
        );
        let actions = backend.actions.clone();
        let mut engine = CuaEngine::new(backend, mock_config()).expect("engine");
        let res = handle_ai_op(
            "ai.new_topic",
            &json!({ "app": "gemini" }),
            &mut engine,
            &no_nn_decide,
        )
        .expect("cmd+n fallback should confirm blank");
        assert_eq!(res["ok"], json!(true));
        assert_eq!(res["blankConfirmed"], json!(true));
        assert_eq!(res["usedShortcutFallback"], json!(true));
        assert_eq!(res["resolvedBy"], json!("cmd_n_fallback"));
        assert!(actions.lock().expect("lock").iter().any(|a| a.starts_with("key:45:")));
    }

    #[test]
    fn attach_folder_supports_nested_menu_trigger() {
        let gemini_backend = MockAiBackend::new(
            "com.google.GeminiMacOS",
            vec![
                make_tree(vec![
                    make_node("plus", None, "AXButton", Some("+"), None, Some(WindowBounds { x: 20.0, y: 700.0, width: 32.0, height: 32.0 })),
                ]),
                make_tree(vec![
                    make_node("plus", None, "AXButton", Some("+"), None, Some(WindowBounds { x: 20.0, y: 700.0, width: 32.0, height: 32.0 })),
                ]),
                make_tree(vec![
                    make_node("menu_item", None, "AXMenuItem", Some("Add new folder…"), None, None),
                ]),
                make_tree(vec![
                    make_node("badge", None, "AXStaticText", None, Some("demo-dir"), None),
                ]),
            ],
        );
        let actions = gemini_backend.actions.clone();
        let mut gemini_engine = CuaEngine::new(gemini_backend, mock_config()).expect("engine");
        let res = handle_ai_op(
            "ai.attach_folder",
            &json!({ "app": "gemini", "folderPath": "/Volumes/extension/tmp/demo-dir" }),
            &mut gemini_engine,
            &no_nn_decide,
        )
        .expect("nested menu attach_folder");
        assert_eq!(res["ok"], json!(true));
        assert_eq!(res["usedNestedMenu"], json!(true));
        assert_eq!(res["verifiedBy"], json!("ax"));
        let log = actions.lock().expect("lock").clone();
        assert!(log.iter().any(|a| a.starts_with("click:")));
        assert!(log.iter().any(|a| a == "invoke:menu_item"));
        assert!(log.iter().any(|a| a == "open_panel:/Volumes/extension/tmp/demo-dir"));
    }

    #[test]
    fn prompt_echo_and_chunked_decode_helpers_work() {
        assert!(is_prompt_echo_only(Some("Say OK"), None, "Say OK"));
        assert!(is_prompt_echo_only(Some("Header\nSay OK"), Some("Header"), "Say OK"));
        assert!(!is_prompt_echo_only(Some("Header\nSay OK\nNN_DAEMON_OK"), Some("Header"), "Say OK"));
        assert_eq!(
            extract_reply_delta(Some("Header\nNN_DAEMON_OK"), Some("Header")).as_deref(),
            Some("NN_DAEMON_OK")
        );
        let chunked = b"5\r\nhello\r\n6\r\n world\r\n0\r\n\r\n";
        assert_eq!(decode_chunked_body(chunked).expect("chunked"), b"hello world");
    }

    #[test]
    fn round1_live_quirks_stop_placeholder_button_input_and_loopback() {
        // 1. Gemini `tab_stop_model_selector` identifier must NOT trigger has_stop.
        let gemini = lookup_ai_app("com.google.GeminiMacOS").expect("gemini");
        let mut model_btn = make_node("ms1", None, "AXButton", Some("Flash"), None, None);
        model_btn.identifier = Some("tab_stop_model_selector".to_string());
        let mut scrollbar = make_node("sb1", None, "AXScrollBar", None, None, None);
        scrollbar.editable = Some(true);
        let mut comp = make_node("c1", None, "AXTextArea", None, Some(""), Some(WindowBounds { x: 100.0, y: 700.0, width: 500.0, height: 40.0 }));
        comp.description = Some("Ask Gemini".to_string());
        let gem_obs = classify_ai_turn_state(&make_tree(vec![model_btn, scrollbar, comp]), None, None, 0, gemini);
        assert!(!gem_obs.has_stop);
        assert_eq!(gem_obs.composer_element_id.as_deref(), Some("c1"));
        assert!(gem_obs.composer_text.is_none());

        // 2. Doubao built-in placeholder in AXValue counts as empty; AXGroup editable=true ignored.
        let doubao = lookup_ai_app("com.work.pc.doubao").expect("doubao");
        let mut grp = make_node("g1", None, "AXGroup", None, Some("wrapper"), Some(WindowBounds { x: 0.0, y: 0.0, width: 900.0, height: 1000.0 }));
        grp.editable = Some(true);
        let d_comp = make_node(
            "dc1",
            None,
            "AXTextArea",
            None,
            Some("发消息或创建任务... / 使用技能 @ 添加资料"),
            Some(WindowBounds { x: 1220.0, y: 942.0, width: 556.0, height: 22.0 }),
        );
        let d_proj_new = make_node("p1", None, "AXButton", Some("proj 项目主页 新对话 更多"), None, None);
        let d_global_new = make_node("gn1", None, "AXButton", Some("新工作任务 ⌘ N"), None, None);
        let d_tree = make_tree(vec![grp, d_comp, d_proj_new, d_global_new]);
        let d_obs = classify_ai_turn_state(&d_tree, None, None, 0, doubao);
        assert_eq!(d_obs.composer_element_id.as_deref(), Some("dc1"));
        assert!(d_obs.composer_text.is_none());
        assert_eq!(
            find_new_topic_button(&d_tree.nodes, doubao, false).map(|n| n.element_id.as_str()),
            Some("gn1")
        );

        // 3. Antigravity loopback resolution prefers IPv4 first.
        let (_, addrs) = parse_loopback_addr("localhost:59318").expect("loopback");
        assert!(addrs[0].is_ipv4());
    }

    #[test]
    fn round2_live_quirks_sidebar_exclusion_strict_blank_and_gemini_files_menu() {
        // 1. Sidebar static texts left of composer excluded from reply_text.
        let doubao = lookup_ai_app("com.work.pc.doubao").expect("doubao");
        let long_chat = "Existing conversation content that spans well over eighty characters so new_topic cannot mistake it for a blank session.";
        let tree = make_tree(vec![
            make_node("win_left", None, "AXStaticText", None, Some("Sidebar history item"), Some(WindowBounds { x: 920.0, y: 200.0, width: 220.0, height: 24.0 })),
            make_node("comp", None, "AXTextArea", None, Some(""), Some(WindowBounds { x: 1220.0, y: 942.0, width: 556.0, height: 22.0 })),
            make_node("msg", None, "AXStaticText", None, Some(long_chat), Some(WindowBounds { x: 1240.0, y: 300.0, width: 480.0, height: 80.0 })),
        ]);
        let obs = classify_ai_turn_state(&tree, None, None, 0, doubao);
        let reply = obs.reply_text.clone().unwrap_or_default();
        assert!(!reply.contains("Sidebar history item"));
        assert!(reply.contains("Existing conversation content"));

        // 2. Unchanged >80-char main pane MUST fail blank confirmation even when has_copy/stop/regen are false.
        assert!(!is_blank_session_confirmed(&obs, &obs, None));

        // 3. Cleared main pane DOES confirm blank.
        let blank_tree = make_tree(vec![
            make_node("win_left", None, "AXStaticText", None, Some("Sidebar history item"), Some(WindowBounds { x: 920.0, y: 200.0, width: 220.0, height: 24.0 })),
            make_node("comp", None, "AXTextArea", None, Some(""), Some(WindowBounds { x: 1220.0, y: 942.0, width: 556.0, height: 22.0 })),
        ]);
        let blank_obs = classify_ai_turn_state(&blank_tree, None, None, 0, doubao);
        assert!(is_blank_session_confirmed(&obs, &blank_obs, None));

        // 4. Gemini nested attach menu matches "Add new folder…" (not files-only "Files"),
        //    and prefers exact recent-folder AXValue when already listed.
        let gemini = lookup_ai_app("com.google.GeminiMacOS").expect("gemini");
        let menu_nodes = vec![
            make_node("m_files", None, "AXMenuItem", Some("Files"), None, None),
            make_node("m_add_folder", None, "AXMenuItem", Some("Add new folder…"), None, None),
        ];
        assert_eq!(
            find_attach_menu_item(&menu_nodes, gemini, Some("/Volumes/tmp/new")).map(|n| n.element_id.as_str()),
            Some("m_add_folder")
        );
        let mut recent = make_node("m_recent_dir", None, "AXMenuItem", Some("demo"), Some("/Volumes/tmp/demo"), None);
        recent.value = Some("/Volumes/tmp/demo".to_string());
        let menu_with_recent = vec![recent, menu_nodes[1].clone()];
        assert_eq!(
            find_attach_menu_item(&menu_with_recent, gemini, Some("/Volumes/tmp/demo")).map(|n| n.element_id.as_str()),
            Some("m_recent_dir")
        );

        // 5. Doubao blank-session placeholder in AXValue counts as empty.
        let d_blank_comp = make_node(
            "dc2",
            None,
            "AXTextArea",
            None,
            Some("把任务交给豆包工作，/\n使用技能或 @ 添加资料\n"),
            Some(WindowBounds { x: 1220.0, y: 942.0, width: 556.0, height: 22.0 }),
        );
        let d_blank_obs = classify_ai_turn_state(&make_tree(vec![d_blank_comp]), None, None, 0, doubao);
        assert!(d_blank_obs.composer_text.is_none());

        // 6. Gemini Task mode trigger matches identifier="chat-input-mode-assign".
        let mut task_btn = make_node("t1", None, "AXButton", None, None, None);
        task_btn.identifier = Some("chat-input-mode-assign".to_string());
        task_btn.description = Some("Task".to_string());
        assert_eq!(
            find_folder_mode_trigger(&[task_btn], gemini).map(|n| n.element_id.as_str()),
            Some("t1")
        );

        // 7. Gemini post-selection folder-access confirmation matches action-button-1 "Allow" only when prompt matches.
        let prompt_node = make_node("ap1", None, "AXStaticText", None, Some("Allow Gemini to access files in demo-dir"), None);
        let mut allow_btn = make_node("ab1", None, "AXButton", None, None, None);
        allow_btn.identifier = Some("action-button-1".to_string());
        allow_btn.description = Some("Allow".to_string());
        assert_eq!(
            find_folder_access_allow_button(&[prompt_node, allow_btn.clone()], "/tmp/demo-dir").map(|n| n.element_id.as_str()),
            Some("ab1")
        );
        assert!(find_folder_access_allow_button(&[allow_btn], "/tmp/demo-dir").is_none());

        // 8. Gemini zero-state suggestion button ("Draft copy for my product pages") must NOT trigger has_copy.
        let mut suggestion = make_node("zs1", None, "AXButton", None, None, None);
        suggestion.identifier = Some("zero_state_suggestion_2".to_string());
        suggestion.description = Some("Draft copy for my product pages".to_string());
        let long_copy_label = make_node("lc1", None, "AXButton", Some("Draft copy for my product pages now"), None, None);
        let zs_obs = classify_ai_turn_state(&make_tree(vec![suggestion, long_copy_label]), None, None, 0, gemini);
        assert!(!zs_obs.has_copy);
    }

    fn gemini_session_tree(
        selected_id: &str,
        composer_val: Option<&str>,
        main_text: Option<&str>,
        extra_nodes: Vec<AxNode>,
    ) -> AxTreeResult {
        let mut s1 = make_node("sb1", None, "AXButton", None, None, Some(WindowBounds { x: 10.0, y: 200.0, width: 180.0, height: 28.0 }));
        s1.identifier = Some("sidebar.conversation.c_alpha".to_string());
        s1.description = Some("Alpha Task".to_string());
        s1.selected = Some(selected_id == "sidebar.conversation.c_alpha");

        let mut s2 = make_node("sb2", None, "AXButton", None, None, Some(WindowBounds { x: 10.0, y: 240.0, width: 180.0, height: 28.0 }));
        s2.identifier = Some("sidebar.conversation.c_beta".to_string());
        s2.description = Some("Beta Task".to_string());
        s2.selected = Some(selected_id == "sidebar.conversation.c_beta");

        let mut search_btn = make_node("srch_btn", None, "AXButton", None, None, Some(WindowBounds { x: 120.0, y: 40.0, width: 24.0, height: 24.0 }));
        search_btn.identifier = Some("sidebar_header_search".to_string());
        search_btn.description = Some("Search".to_string());

        let comp = make_node("comp", None, "AXTextArea", None, composer_val, Some(WindowBounds { x: 260.0, y: 700.0, width: 600.0, height: 32.0 }));

        let mut nodes = vec![s1, s2, search_btn, comp];
        if let Some(txt) = main_text {
            nodes.push(make_node("m1", None, "AXStaticText", None, Some(txt), Some(WindowBounds { x: 280.0, y: 300.0, width: 500.0, height: 40.0 })));
        }
        nodes.extend(extra_nodes);
        make_tree(nodes)
    }

    fn route_fixture(title: &str, sidebar_id: Option<&str>) -> SessionRouteRecord {
        SessionRouteRecord {
            session_id: "sess_test".into(),
            app_bundle_id: "com.google.GeminiMacOS".into(),
            app_display_name: "Gemini".into(),
            session_title: title.into(),
            search_query: Some(title.into()),
            project: None,
            conversation_id: None,
            sidebar_element_id: sidebar_id.map(str::to_string),
            match_mode: "contains".into(),
            created_at_ms: 1,
            updated_at_ms: 1,
            one_shot: false,
            ttl_sec: DEFAULT_SESSION_TTL_SEC,
            expires_at_ms: None,
        }
    }

    #[test]
    fn register_capture_active_and_deliver_via_active_and_sidebar_click() {
        let noop_decide = |_: &Value| -> Result<Value, String> { Ok(json!({"decision":"abstain"})) };
        let empty_env = AntigravityEnv::default();

        // Capture active session captures both title and sidebarElementId.
        let t_alpha = gemini_session_tree("sidebar.conversation.c_alpha", None, Some("Prev reply"), vec![]);
        let mut eng = CuaEngine::new(
            MockAiBackend::new("com.google.GeminiMacOS", vec![t_alpha.clone()]),
            CuaConfig::default(),
        ).unwrap();
        let rec = resolve_registration_payload(
            &json!({"app":"com.google.GeminiMacOS","captureActive":true,"id":"r1"}),
            &mut eng,
            &empty_env,
        ).unwrap();
        assert_eq!(rec.session_id, "r1");
        assert_eq!(rec.session_title, "Alpha Task");
        assert_eq!(rec.sidebar_element_id.as_deref(), Some("sidebar.conversation.c_alpha"));
        assert!(!rec.one_shot);
        assert_eq!(rec.ttl_sec, DEFAULT_SESSION_TTL_SEC);
        assert!(rec.expires_at_ms.is_some());

        let mut eng_opts = CuaEngine::new(
            MockAiBackend::new("com.google.GeminiMacOS", vec![t_alpha.clone()]),
            CuaConfig::default(),
        ).unwrap();
        let rec_os = resolve_registration_payload(
            &json!({"app":"com.google.GeminiMacOS","captureActive":true,"id":"r_os","oneShot":true,"ttlSec":0}),
            &mut eng_opts,
            &empty_env,
        ).unwrap();
        assert!(rec_os.one_shot);
        assert_eq!(rec_os.ttl_sec, 0);
        assert_eq!(rec_os.expires_at_ms, None);

        // Deliver when already active -> focusMethod=already_active, verifiedBy=message_echo.
        let t_pasted = gemini_session_tree("sidebar.conversation.c_alpha", Some("ping hello world"), Some("Prev reply"), vec![]);
        let t_sent = gemini_session_tree("sidebar.conversation.c_alpha", None, Some("ping hello world"), vec![]);
        let mut eng_active = CuaEngine::new(
            MockAiBackend::new("com.google.GeminiMacOS", vec![t_alpha.clone(), t_pasted.clone(), t_sent.clone()]),
            CuaConfig::default(),
        ).unwrap();
        let res = handle_deliver(
            &rec,
            &json!({"message":"ping hello world","pollMs":50,"verifyTimeoutMs":500}),
            &mut eng_active,
            &noop_decide,
            &empty_env,
        ).unwrap();
        assert_eq!(res["delivered"], true);
        assert_eq!(res["focusMethod"], "already_active");
        assert_eq!(res["verifiedBy"], "message_echo");

        // Deliver via sidebar_click (currently on Beta, route targets Alpha).
        let t_beta = gemini_session_tree("sidebar.conversation.c_beta", None, Some("Beta msg"), vec![]);
        let mut eng_click = CuaEngine::new(
            MockAiBackend::new(
                "com.google.GeminiMacOS",
                vec![t_beta, t_alpha.clone(), t_pasted, t_sent],
            ),
            CuaConfig::default(),
        ).unwrap();
        let res2 = handle_deliver(
            &rec,
            &json!({"message":"ping hello world","pollMs":50,"verifyTimeoutMs":500}),
            &mut eng_click,
            &noop_decide,
            &empty_env,
        ).unwrap();
        assert_eq!(res2["delivered"], true);
        assert_eq!(res2["focusMethod"], "sidebar_click");
    }

    #[test]
    fn deliver_via_sidebar_search_succeeds() {
        let noop_decide = |_: &Value| -> Result<Value, String> { Ok(json!({"decision":"abstain"})) };
        let empty_env = AntigravityEnv::default();
        let route = route_fixture("Gamma Hidden", None);

        let initial = gemini_session_tree("sidebar.conversation.c_beta", None, Some("Beta"), vec![]);
        let sf = make_node("sf1", None, "AXSearchField", Some("Search"), None, Some(WindowBounds { x: 20.0, y: 80.0, width: 160.0, height: 24.0 }));
        let with_search = gemini_session_tree("sidebar.conversation.c_beta", None, Some("Beta"), vec![sf.clone()]);
        let hit = make_node("hit1", None, "AXButton", Some("Gamma Hidden"), None, Some(WindowBounds { x: 20.0, y: 120.0, width: 160.0, height: 28.0 }));
        let with_hit = gemini_session_tree("sidebar.conversation.c_beta", None, Some("Beta"), vec![sf, hit]);

        let mut g_sel = make_node("sb_gamma", None, "AXButton", None, None, Some(WindowBounds { x: 10.0, y: 200.0, width: 180.0, height: 28.0 }));
        g_sel.identifier = Some("sidebar.conversation.c_gamma".to_string());
        g_sel.description = Some("Gamma Hidden".to_string());
        g_sel.selected = Some(true);
        let on_gamma = gemini_session_tree("none", None, Some("Gamma body"), vec![g_sel.clone()]);
        let on_gamma_pasted = gemini_session_tree("none", Some("callback msg"), Some("Gamma body"), vec![g_sel.clone()]);
        let on_gamma_sent = gemini_session_tree("none", None, Some("callback msg"), vec![g_sel]);

        let mut eng = CuaEngine::new(
            MockAiBackend::new(
                "com.google.GeminiMacOS",
                vec![initial, with_search, with_hit, on_gamma, on_gamma_pasted, on_gamma_sent],
            ),
            CuaConfig::default(),
        ).unwrap();
        let res = handle_deliver(
            &route,
            &json!({"message":"callback msg","pollMs":50,"verifyTimeoutMs":500}),
            &mut eng,
            &noop_decide,
            &empty_env,
        ).unwrap();
        assert_eq!(res["delivered"], true);
        assert_eq!(res["focusMethod"], "sidebar_search");
    }

    #[test]
    fn deliver_fail_closed_guards() {
        let noop_decide = |_: &Value| -> Result<Value, String> { Ok(json!({"decision":"abstain"})) };
        let empty_env = AntigravityEnv::default();

        // 1. SESSION_AMBIGUOUS (two equally partial matches, no exact match)
        let mut dup1 = make_node("sb3", None, "AXButton", None, None, Some(WindowBounds { x: 10.0, y: 280.0, width: 180.0, height: 28.0 }));
        dup1.identifier = Some("sidebar.conversation.c_dup1".to_string());
        dup1.description = Some("Alpha Task Part 1".to_string());
        let mut dup2 = make_node("sb4", None, "AXButton", None, None, Some(WindowBounds { x: 10.0, y: 320.0, width: 180.0, height: 28.0 }));
        dup2.identifier = Some("sidebar.conversation.c_dup2".to_string());
        dup2.description = Some("Alpha Task Part 2".to_string());
        let ambig_tree = gemini_session_tree("sidebar.conversation.c_beta", None, None, vec![dup1, dup2]);
        let mut eng_ambig = CuaEngine::new(
            MockAiBackend::new("com.google.GeminiMacOS", vec![ambig_tree]),
            CuaConfig::default(),
        ).unwrap();
        let err = handle_deliver(
            &route_fixture("Alpha Task Part", None),
            &json!({"message":"hi"}),
            &mut eng_ambig,
            &noop_decide,
            &empty_env,
        ).unwrap_err();
        assert!(err.message.contains("SESSION_AMBIGUOUS"), "got {}", err.message);

        // 2. SESSION_NOT_FOUND (no matching search trigger/result)
        let nf_tree = make_tree(vec![make_node("c1", None, "AXTextArea", None, None, Some(WindowBounds { x: 260.0, y: 700.0, width: 600.0, height: 32.0 }))]);
        let mut eng_nf = CuaEngine::new(
            MockAiBackend::new("com.google.GeminiMacOS", vec![nf_tree]),
            CuaConfig::default(),
        ).unwrap();
        let err = handle_deliver(
            &route_fixture("Nonexistent", None),
            &json!({"message":"hi"}),
            &mut eng_nf,
            &noop_decide,
            &empty_env,
        ).unwrap_err();
        assert!(err.message.contains("SESSION_NOT_FOUND"), "got {}", err.message);

        // 3. SESSION_FOCUS_UNVERIFIED (click leaves wrong session selected)
        let t_beta = gemini_session_tree("sidebar.conversation.c_beta", None, None, vec![]);
        let mut eng_unv = CuaEngine::new(
            MockAiBackend::new("com.google.GeminiMacOS", vec![t_beta]),
            CuaConfig::default(),
        ).unwrap();
        let err = handle_deliver(
            &route_fixture("Alpha Task", Some("sidebar.conversation.c_alpha")),
            &json!({"message":"hi"}),
            &mut eng_unv,
            &noop_decide,
            &empty_env,
        ).unwrap_err();
        assert!(err.message.contains("SESSION_FOCUS_UNVERIFIED"), "got {}", err.message);

        // 4. TARGET_BUSY_GENERATING
        let stop_btn = make_node("stop", None, "AXButton", Some("Stop response"), None, None);
        let t_busy = gemini_session_tree("sidebar.conversation.c_alpha", None, Some("Working"), vec![stop_btn]);
        let mut eng_busy = CuaEngine::new(
            MockAiBackend::new("com.google.GeminiMacOS", vec![t_busy]),
            CuaConfig::default(),
        ).unwrap();
        let err = handle_deliver(
            &route_fixture("Alpha Task", Some("sidebar.conversation.c_alpha")),
            &json!({"message":"hi","waitIdleMs":0}),
            &mut eng_busy,
            &noop_decide,
            &empty_env,
        ).unwrap_err();
        assert!(err.message.contains("TARGET_BUSY_GENERATING"), "got {}", err.message);

        // 5. TARGET_AWAITING_USER
        let dlg = make_node("dlg", None, "AXDialog", Some("Permission"), None, None);
        let approve = make_node("ap1", Some("dlg"), "AXButton", Some("Allow"), None, None);
        let deny = make_node("dn1", Some("dlg"), "AXButton", Some("Deny"), None, None);
        let t_wait = gemini_session_tree("sidebar.conversation.c_alpha", None, Some("Approve action?"), vec![dlg, approve, deny]);
        let mut eng_wait = CuaEngine::new(
            MockAiBackend::new("com.google.GeminiMacOS", vec![t_wait]),
            CuaConfig::default(),
        ).unwrap();
        let err = handle_deliver(
            &route_fixture("Alpha Task", Some("sidebar.conversation.c_alpha")),
            &json!({"message":"hi","waitIdleMs":0}),
            &mut eng_wait,
            &noop_decide,
            &empty_env,
        ).unwrap_err();
        assert!(err.message.contains("TARGET_AWAITING_USER"), "got {}", err.message);

        // 6. COMPOSER_NOT_EMPTY
        let t_draft = gemini_session_tree("sidebar.conversation.c_alpha", Some("my unsent draft"), None, vec![]);
        let mut eng_draft = CuaEngine::new(
            MockAiBackend::new("com.google.GeminiMacOS", vec![t_draft]),
            CuaConfig::default(),
        ).unwrap();
        let err = handle_deliver(
            &route_fixture("Alpha Task", Some("sidebar.conversation.c_alpha")),
            &json!({"message":"hi","waitIdleMs":0}),
            &mut eng_draft,
            &noop_decide,
            &empty_env,
        ).unwrap_err();
        assert!(err.message.contains("COMPOSER_NOT_EMPTY"), "got {}", err.message);

        // 7. DELIVERY_UNVERIFIED (composer never clears after submit)
        let t_stuck = gemini_session_tree("sidebar.conversation.c_alpha", None, Some("unchanged"), vec![]);
        let t_stuck_filled = gemini_session_tree("sidebar.conversation.c_alpha", Some("stuck msg"), Some("unchanged"), vec![]);
        let mut eng_stuck = CuaEngine::new(
            MockAiBackend::new("com.google.GeminiMacOS", vec![t_stuck, t_stuck_filled]),
            CuaConfig::default(),
        ).unwrap();
        let err = handle_deliver(
            &route_fixture("Alpha Task", Some("sidebar.conversation.c_alpha")),
            &json!({"message":"stuck msg","waitIdleMs":0,"pollMs":50,"verifyTimeoutMs":220}),
            &mut eng_stuck,
            &noop_decide,
            &empty_env,
        ).unwrap_err();
        assert!(err.message.contains("DELIVERY_UNVERIFIED"), "got {}", err.message);
    }

    #[test]
    fn classify_picks_bottom_most_copy_button_for_multi_turn() {
        let gemini = lookup_ai_app("com.google.GeminiMacOS").expect("gemini");
        let old_copy = make_node(
            "copy_old",
            None,
            "AXButton",
            Some("Copy response"),
            None,
            Some(WindowBounds { x: 300.0, y: 200.0, width: 24.0, height: 24.0 }),
        );
        let new_copy = make_node(
            "copy_new",
            None,
            "AXButton",
            Some("Copy response"),
            None,
            Some(WindowBounds { x: 300.0, y: 600.0, width: 24.0, height: 24.0 }),
        );
        let obs = classify_ai_turn_state(&make_tree(vec![old_copy, new_copy]), None, None, 0, gemini);
        assert_eq!(obs.copy_element_id.as_deref(), Some("copy_new"));
    }
}
