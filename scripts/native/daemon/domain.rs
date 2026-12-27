//! Generic multi-domain traits and world-state frame ontology for `nn-daemon`.
//!
//! Slices 2 (`Code` FSEvents) and 3 (`Browser` CDP) implement `DomainAdapter`
//! and plug straight into the same daemon runtime, `EventBus`, and `ActionLease`.

use crate::cua::types::{AxTreeResult, ObservationQuality};
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DomainKind {
    Cua,
    Code,
    Browser,
}

impl DomainKind {
    pub const ALL: [DomainKind; 3] = [DomainKind::Cua, DomainKind::Code, DomainKind::Browser];

    pub fn as_str(&self) -> &'static str {
        match self {
            DomainKind::Cua => "cua",
            DomainKind::Code => "code",
            DomainKind::Browser => "browser",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "cua" | "desktop" | "gui" => Some(DomainKind::Cua),
            "code" | "cli" | "fs" => Some(DomainKind::Code),
            "browser" | "web" | "cdp" => Some(DomainKind::Browser),
            _ => None,
        }
    }
}

/// An explicitly registered watched target (zero 24/7 global scanning).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WatchTarget {
    pub target_id: String,
    pub domain: DomainKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bundle_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pid: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    /// `"chat_mention"`, `"ai_app"`, `"window"`, `"fs"`, `"cdp"`, etc.
    pub mode: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    pub added_at_ms: i64,
}

/// One bounded in-memory world-state frame for a watched target.
/// NEVER persisted verbatim to SQLite (passive text stays volatile in RAM only).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorldFrame {
    pub epoch: u64,
    pub target_id: String,
    pub domain: DomainKind,
    pub timestamp_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub window_id: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quality: Option<ObservationQuality>,
    /// Compact structured summary safe for `/v1/state` projection.
    pub summary: Value,
    /// Full in-memory AX snapshot kept only in the bounded ring buffer (never serialized to SQLite).
    #[serde(skip)]
    pub ax_tree: Option<AxTreeResult>,
}

/// Domain adapter contract shared across CUA (`Slice 1`), Code (`Slice 2`), and Browser (`Slice 3`).
pub trait DomainAdapter: Send + Sync {
    fn kind(&self) -> DomainKind;
    fn snapshot(&self, target_id: Option<&str>) -> Result<Value, String>;
    fn execute_op(&self, op: &str, args: &Value) -> Result<Value, String>;
    fn add_watch(&self, spec: &Value) -> Result<WatchTarget, String>;
    fn remove_watch(&self, target_id: &str) -> Result<bool, String>;
}
