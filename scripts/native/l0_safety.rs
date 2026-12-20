//! L0 pure safety & privacy redaction gate (`l0.safety_gate`).
//!
//! Zero IO, zero global mutable state, deterministic, `Send + Sync`.
//! Delegates every discrete decision directly to `crate::gui_tables` and
//! `appsdk_table_engine` (`eval_deny_guards`, `decide`).

use crate::chip_registry::assert_l0_port_size;
use crate::gui_tables::{
    self, eval_slider_guard_with_table, eval_wechat_write_guard, SliderGuardRow,
    ALLOW_FILE_HELPER, BLOCKED_READ_ONLY_CHAT, REDACTED_APPS, RELAY_POLICY_V1,
    SLIDER_POLICY_V1, SLIDER_WRITE_RULES, WRITABLE_ALLOWLIST,
};
use appsdk_table_engine::{decide, eval_deny_guards, DenyGuard, Mode};

/// Cold safety policy table controlling write allowlists, guards, and redaction.
#[derive(Clone, Copy, Debug)]
pub struct SafetyPolicyTable<'a> {
    pub writable_allowlist: &'a [&'a str],
    pub redacted_apps: &'a [&'a str],
    pub read_only_no_actuation: bool,
    pub default_redact_private: bool,
    pub slider_rules: &'a [SliderGuardRow],
    pub disabled_blocked_code: &'static str,
    pub not_found_code: &'static str,
    pub empty_text_code: &'static str,
}

impl SafetyPolicyTable<'static> {
    pub const DEFAULT: Self = Self {
        writable_allowlist: WRITABLE_ALLOWLIST,
        redacted_apps: REDACTED_APPS,
        read_only_no_actuation: gui_tables::SERVICE_DEFAULTS.read_only_no_actuation,
        default_redact_private: gui_tables::SERVICE_DEFAULTS.default_redact_private,
        slider_rules: SLIDER_WRITE_RULES,
        disabled_blocked_code: SLIDER_POLICY_V1.disabled_blocked_code,
        not_found_code: SLIDER_POLICY_V1.not_found_code,
        empty_text_code: RELAY_POLICY_V1.empty_text_code,
    };
}

/// Compact hot port returned by all L0 safety checks (`24B <= 64B`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SafetyVerdict {
    pub allowed: bool,
    pub code: &'static str,
}

const _: () = assert_l0_port_size::<SafetyVerdict>();

impl SafetyVerdict {
    #[inline]
    pub const fn allow(code: &'static str) -> Self {
        Self { allowed: true, code }
    }

    #[inline]
    pub const fn deny(code: &'static str) -> Self {
        Self {
            allowed: false,
            code,
        }
    }
}

/// Check WeChat write permission strictly through `gui_tables::eval_wechat_write_guard`.
pub fn check_wechat_write(
    title: &str,
    writable: bool,
    policy: &SafetyPolicyTable<'_>,
) -> SafetyVerdict {
    match eval_wechat_write_guard(writable, title, policy.writable_allowlist) {
        Ok(code) => SafetyVerdict::allow(code),
        Err(code) if code == BLOCKED_READ_ONLY_CHAT => SafetyVerdict::deny(BLOCKED_READ_ONLY_CHAT),
        Err(_) => SafetyVerdict::deny(BLOCKED_READ_ONLY_CHAT),
    }
}

/// Check whether a located slider is writable strictly through `gui_tables::eval_slider_guard_with_table`.
pub fn check_slider_write(disabled: bool, policy: &SafetyPolicyTable<'_>) -> SafetyVerdict {
    check_slider_write_with_found(true, disabled, policy)
}

/// Check slider presence and disabled status strictly through `gui_tables::eval_slider_guard_with_table`.
pub fn check_slider_write_with_found(
    found: bool,
    disabled: bool,
    policy: &SafetyPolicyTable<'_>,
) -> SafetyVerdict {
    match eval_slider_guard_with_table(policy.slider_rules, found, disabled) {
        Ok(code) => SafetyVerdict::allow(code),
        Err(code) => SafetyVerdict::deny(code),
    }
}

struct RelayTextCtx<'a> {
    text: &'a str,
}

fn deny_empty_relay_text(ctx: &RelayTextCtx<'_>) -> bool {
    ctx.text.trim().is_empty()
}

/// Check relay payload non-emptiness strictly through `appsdk_table_engine::eval_deny_guards`.
pub fn check_relay_text(text: &str, policy: &SafetyPolicyTable<'_>) -> SafetyVerdict {
    let ctx = RelayTextCtx { text };
    let guards: [DenyGuard<RelayTextCtx<'_>>; 1] = [(deny_empty_relay_text, policy.empty_text_code)];
    match eval_deny_guards(&ctx, &guards) {
        Ok(()) => SafetyVerdict::allow("ALLOW_RELAY_TEXT"),
        Err(_) => SafetyVerdict::deny(policy.empty_text_code),
    }
}

struct PointWindowCtx {
    x: i64,
    y: i64,
    wx: i64,
    wy: i64,
    ww: i64,
    wh: i64,
}

fn deny_invalid_window(ctx: &PointWindowCtx) -> bool {
    ctx.ww <= 0 || ctx.wh <= 0
}

fn deny_outside_window(ctx: &PointWindowCtx) -> bool {
    ctx.x < ctx.wx || ctx.y < ctx.wy || ctx.x >= ctx.wx + ctx.ww || ctx.y >= ctx.wy + ctx.wh
}

const POINT_GUARDS: [DenyGuard<PointWindowCtx>; 2] = [
    (deny_invalid_window, "INVALID_WINDOW_BOUNDS"),
    (deny_outside_window, "POINT_OUT_OF_WINDOW"),
];

/// Check that `(x, y)` lies strictly inside window `[wx, wx+ww) x [wy, wy+wh)` via `eval_deny_guards`.
pub fn check_point_in_window(
    x: i32,
    y: i32,
    wx: i32,
    wy: i32,
    ww: i32,
    wh: i32,
) -> SafetyVerdict {
    let ctx = PointWindowCtx {
        x: x as i64,
        y: y as i64,
        wx: wx as i64,
        wy: wy as i64,
        ww: ww as i64,
        wh: wh as i64,
    };
    match eval_deny_guards(&ctx, &POINT_GUARDS) {
        Ok(()) => SafetyVerdict::allow("ALLOW_POINT_IN_WINDOW"),
        Err(code) if code == "INVALID_WINDOW_BOUNDS" => SafetyVerdict::deny("INVALID_WINDOW_BOUNDS"),
        Err(_) => SafetyVerdict::deny("POINT_OUT_OF_WINDOW"),
    }
}

#[derive(Clone, Copy, Debug)]
struct RedactionRule {
    redact_enabled: bool,
    exempt: bool,
    empty_label: bool,
    replace_with_redacted: bool,
}

const REDACTION_RULES: &[RedactionRule] = &[
    RedactionRule {
        redact_enabled: false,
        exempt: false,
        empty_label: false,
        replace_with_redacted: false,
    },
    RedactionRule {
        redact_enabled: true,
        exempt: true,
        empty_label: false,
        replace_with_redacted: false,
    },
    RedactionRule {
        redact_enabled: true,
        exempt: false,
        empty_label: true,
        replace_with_redacted: false,
    },
    RedactionRule {
        redact_enabled: true,
        exempt: false,
        empty_label: false,
        replace_with_redacted: true,
    },
];

/// Redact private chat/contact labels strictly via `appsdk_table_engine::decide`.
pub fn redact_private_label(
    label: &str,
    is_allowlisted: bool,
    is_web: bool,
    redact: bool,
) -> String {
    let exempt = is_allowlisted || is_web;
    let empty_label = label.is_empty();
    let matched = decide(
        REDACTION_RULES,
        Mode::Unique,
        |r| {
            r.redact_enabled == redact
                && (!r.redact_enabled || r.exempt == exempt)
                && (!r.redact_enabled || r.exempt || r.empty_label == empty_label)
        },
        |r| Ok(r.replace_with_redacted),
    );
    match matched {
        Ok(plans) if plans.first().copied().unwrap_or(true) => "[redacted]".to_string(),
        Ok(_) => label.to_string(),
        Err(_) => "[redacted]".to_string(),
    }
}

/// Public re-export helper checking whether a WeChat chat is allowed to write using the default policy.
#[inline]
pub fn wechat_write_allowed(title: &str, writable: bool) -> bool {
    check_wechat_write(title, writable, &SafetyPolicyTable::DEFAULT)
        == SafetyVerdict::allow(ALLOW_FILE_HELPER)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wechat_write_gate_and_cold_mutation() {
        let pol = SafetyPolicyTable::DEFAULT;
        assert_eq!(
            check_wechat_write("文件传输助手", true, &pol),
            SafetyVerdict::allow(ALLOW_FILE_HELPER)
        );
        assert_eq!(
            check_wechat_write("文件传输助手", false, &pol),
            SafetyVerdict::deny(BLOCKED_READ_ONLY_CHAT)
        );
        assert_eq!(
            check_wechat_write("某私聊", true, &pol),
            SafetyVerdict::deny(BLOCKED_READ_ONLY_CHAT)
        );
        assert!(wechat_write_allowed("文件助手", true));
        assert!(!wechat_write_allowed("某群聊(3)", true));
    }

    #[test]
    fn slider_relay_and_window_bounds_gates() {
        let pol = SafetyPolicyTable::DEFAULT;
        assert_eq!(
            check_slider_write(false, &pol),
            SafetyVerdict::allow("ALLOW_SLIDER_DRAG")
        );
        assert_eq!(
            check_slider_write(true, &pol),
            SafetyVerdict::deny("BLOCKED_DISABLED_SLIDER")
        );
        assert_eq!(
            check_slider_write_with_found(false, false, &pol),
            SafetyVerdict::deny("SLIDER_NOT_FOUND")
        );
        assert_eq!(
            check_relay_text("   ", &pol),
            SafetyVerdict::deny("EMPTY_COPIED_TEXT")
        );
        assert_eq!(
            check_relay_text("hello", &pol),
            SafetyVerdict::allow("ALLOW_RELAY_TEXT")
        );
        assert_eq!(
            check_point_in_window(100, 100, 50, 50, 200, 200),
            SafetyVerdict::allow("ALLOW_POINT_IN_WINDOW")
        );
        assert_eq!(
            check_point_in_window(250, 100, 50, 50, 200, 200),
            SafetyVerdict::deny("POINT_OUT_OF_WINDOW")
        );
        assert_eq!(
            check_point_in_window(0, 0, 0, 0, 0, 100),
            SafetyVerdict::deny("INVALID_WINDOW_BOUNDS")
        );
    }

    #[test]
    fn redacts_private_labels_unless_exempt_or_disabled() {
        assert_eq!(redact_private_label("张三", false, false, true), "[redacted]");
        assert_eq!(redact_private_label("文件传输助手", true, false, true), "文件传输助手");
        assert_eq!(redact_private_label("网络结果", false, true, true), "网络结果");
        assert_eq!(redact_private_label("张三", false, false, false), "张三");
        assert_eq!(redact_private_label("", false, false, true), "");
    }
}
