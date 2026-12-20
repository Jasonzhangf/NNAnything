//! L0 pure relay formatting, dual-thumb ordering, and deterministic action JSON builders (`l0.action_format`).
//!
//! Zero IO, zero global mutable state, deterministic, `Send + Sync`.
//! Reuses `crate::gui_tables` (`appsdk_table_engine`) and `crate::json::escape_json_str`.

use crate::chip_registry::assert_l0_port_size;
use crate::gui_tables::{
    eval_dual_thumb_order_with_table, DualThumbOrderRule, DUAL_THUMB_ORDER_RULES,
    RELAY_POLICY_V1, RELAY_QUOTE_MODES, SLIDER_POLICY_V1,
};
use crate::json::escape_json_str;
use appsdk_table_engine::{decide, find_rule, Mode};

/// Cold action-formatting policy referencing authoritative `gui_tables` rows.
#[derive(Clone, Copy, Debug)]
pub struct ActionFormatPolicy<'a> {
    pub drag_button: &'static str,
    pub drag_steps: u32,
    pub default_separator: &'static str,
    pub space_after_sep: bool,
    pub default_quote_mode: &'static str,
    pub quote_modes: &'a [(&'a str, &'a str)],
    pub dual_thumb_rules: &'a [DualThumbOrderRule],
}

impl ActionFormatPolicy<'static> {
    pub const DEFAULT: Self = Self {
        drag_button: SLIDER_POLICY_V1.drag_button,
        drag_steps: SLIDER_POLICY_V1.drag_steps,
        default_separator: RELAY_POLICY_V1.default_separator,
        space_after_sep: RELAY_POLICY_V1.space_after_sep,
        default_quote_mode: "inline",
        quote_modes: RELAY_QUOTE_MODES,
        dual_thumb_rules: DUAL_THUMB_ORDER_RULES,
    };
}

/// Compact hot port for dual-thumb target ordering (`24B <= 64B`).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct DualThumbOrder {
    pub low: f64,
    pub high: f64,
    pub action: &'static str,
}

const _: () = assert_l0_port_size::<DualThumbOrder>();

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ThumbFirst {
    LowThenHigh,
    HighThenLow,
}

#[derive(Clone, Copy, Debug)]
struct DragSeqRule {
    low_crosses_cur_high: bool,
    first: ThumbFirst,
}

const DUAL_THUMB_DRAG_SEQ_RULES: &[DragSeqRule] = &[
    DragSeqRule {
        low_crosses_cur_high: true,
        first: ThumbFirst::HighThenLow,
    },
    DragSeqRule {
        low_crosses_cur_high: false,
        first: ThumbFirst::LowThenHigh,
    },
];

/// Deterministically compose a relay message matching `nn_gui_service.py:format_relay_message`.
pub fn format_relay_message(
    prefix: &str,
    copied: &str,
    sep: Option<&str>,
    quote_mode: &str,
    space_after_sep: Option<bool>,
    policy: &ActionFormatPolicy<'_>,
) -> String {
    let eff_sep = sep.unwrap_or(policy.default_separator);
    let eff_space = if space_after_sep.unwrap_or(policy.space_after_sep) {
        " "
    } else {
        ""
    };
    let tmpl = find_rule(policy.quote_modes, |r| r.0 == quote_mode)
        .ok()
        .flatten()
        .map(|r| r.1)
        .unwrap_or("{prefix}{sep}{space}{text}");
    let pf = prefix.trim();
    let tx = copied.trim();
    if pf.is_empty() {
        return tx.to_string();
    }
    tmpl.replace("{prefix}", pf)
        .replace("{sep}", eff_sep)
        .replace("{space}", eff_space)
        .replace("{text}", tx)
}

/// Enforce non-crossing dual-thumb target order strictly through `gui_tables::eval_dual_thumb_order_with_table`.
pub fn order_dual_thumb_drags_with_policy(
    cur_lo_ratio: f64,
    cur_hi_ratio: f64,
    tgt_lo_ratio: f64,
    tgt_hi_ratio: f64,
    policy: &ActionFormatPolicy<'_>,
) -> Result<DualThumbOrder, &'static str> {
    if ![cur_lo_ratio, cur_hi_ratio, tgt_lo_ratio, tgt_hi_ratio]
        .iter()
        .all(|v| v.is_finite())
    {
        return Err("NON_FINITE_SLIDER_RATIO");
    }
    let (low, high, action) =
        eval_dual_thumb_order_with_table(policy.dual_thumb_rules, tgt_lo_ratio, tgt_hi_ratio)?;
    Ok(DualThumbOrder { low, high, action })
}

/// Enforce non-crossing dual-thumb target order using the default `gui_tables::DUAL_THUMB_ORDER_RULES`.
pub fn order_dual_thumb_drags(
    cur_lo_ratio: f64,
    cur_hi_ratio: f64,
    tgt_lo_ratio: f64,
    tgt_hi_ratio: f64,
) -> Result<DualThumbOrder, &'static str> {
    order_dual_thumb_drags_with_policy(
        cur_lo_ratio,
        cur_hi_ratio,
        tgt_lo_ratio,
        tgt_hi_ratio,
        &ActionFormatPolicy::DEFAULT,
    )
}

/// Choose drag sequence order (`LowThenHigh` vs `HighThenLow`) so moving thumbs never cross current positions.
pub fn dual_thumb_drag_sequence(
    cur_lo_ratio: f64,
    cur_hi_ratio: f64,
    tgt_lo_ratio: f64,
    tgt_hi_ratio: f64,
) -> Result<ThumbFirst, &'static str> {
    let ord = order_dual_thumb_drags(cur_lo_ratio, cur_hi_ratio, tgt_lo_ratio, tgt_hi_ratio)?;
    let low_crosses_cur_high = ord.low >= cur_hi_ratio;
    let plans = decide(
        DUAL_THUMB_DRAG_SEQ_RULES,
        Mode::Unique,
        |r| r.low_crosses_cur_high == low_crosses_cur_high,
        |r| Ok(r.first),
    )?;
    Ok(plans[0])
}

/// Build deterministic `mouse.click` primitive JSON matching `gui_tables::ACTION_PRIMITIVES`.
pub fn mouse_click_json(
    button: &str,
    clicks: u32,
    x: i32,
    y: i32,
    target_app: &str,
    frame_seq: u64,
) -> String {
    format!(
        "{{\"type\":\"mouse.click\",\"button\":{},\"clicks\":{},\"x\":{},\"y\":{},\"targetApp\":{},\"frameSeq\":{}}}",
        escape_json_str(button),
        clicks,
        x,
        y,
        escape_json_str(target_app),
        frame_seq
    )
}

/// Build deterministic `mouse.drag` primitive JSON matching `gui_tables::ACTION_PRIMITIVES`.
#[allow(clippy::too_many_arguments)]
pub fn mouse_drag_json(
    button: &str,
    start_x: i32,
    start_y: i32,
    end_x: i32,
    end_y: i32,
    steps: u32,
    target_app: &str,
    frame_seq: u64,
) -> String {
    format!(
        "{{\"type\":\"mouse.drag\",\"button\":{},\"startX\":{},\"startY\":{},\"endX\":{},\"endY\":{},\"steps\":{},\"targetApp\":{},\"frameSeq\":{}}}",
        escape_json_str(button),
        start_x,
        start_y,
        end_x,
        end_y,
        steps,
        escape_json_str(target_app),
        frame_seq
    )
}

/// Build deterministic `key.combo` primitive JSON matching `gui_tables::ACTION_PRIMITIVES`.
pub fn key_combo_json(keys: &[&str], target_app: &str, frame_seq: u64) -> String {
    let mut keys_json = String::from("[");
    for (i, k) in keys.iter().enumerate() {
        if i > 0 {
            keys_json.push(',');
        }
        keys_json.push_str(&escape_json_str(k));
    }
    keys_json.push(']');
    format!(
        "{{\"type\":\"key.combo\",\"keys\":{},\"targetApp\":{},\"frameSeq\":{}}}",
        keys_json,
        escape_json_str(target_app),
        frame_seq
    )
}

/// Build deterministic `key.tap` primitive JSON matching `gui_tables::ACTION_PRIMITIVES`.
pub fn key_tap_json(key: &str, target_app: &str, frame_seq: u64) -> String {
    format!(
        "{{\"type\":\"key.tap\",\"key\":{},\"targetApp\":{},\"frameSeq\":{}}}",
        escape_json_str(key),
        escape_json_str(target_app),
        frame_seq
    )
}

/// Build deterministic `text.input` primitive JSON matching `gui_tables::ACTION_PRIMITIVES`.
pub fn text_input_json(text: &str, mode: &str, target_app: &str, frame_seq: u64) -> String {
    format!(
        "{{\"type\":\"text.input\",\"text\":{},\"mode\":{},\"targetApp\":{},\"frameSeq\":{}}}",
        escape_json_str(text),
        escape_json_str(mode),
        escape_json_str(target_app),
        frame_seq
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn relay_message_matches_python_modes_and_empty_prefix() {
        let pol = ActionFormatPolicy::DEFAULT;
        assert_eq!(
            format_relay_message("来自网页", "hello world", None, "inline", None, &pol),
            "来自网页:hello world"
        );
        assert_eq!(
            format_relay_message("来自网页", "hello world", Some("："), "inline", Some(true), &pol),
            "来自网页： hello world"
        );
        assert_eq!(
            format_relay_message("标题", "内容", None, "newline", None, &pol),
            "标题:\n内容"
        );
        assert_eq!(
            format_relay_message("标题", "内容", None, "blockquote", None, &pol),
            "标题:\n> 内容"
        );
        assert_eq!(
            format_relay_message("   ", "  raw  ", None, "inline", None, &pol),
            "raw"
        );
    }

    #[test]
    fn dual_thumb_ordering_and_drag_sequence() {
        let o1 = order_dual_thumb_drags(0.2, 0.8, 0.3, 0.7).unwrap();
        assert_eq!(o1.low, 0.3);
        assert_eq!(o1.high, 0.7);
        assert_eq!(o1.action, "KEEP_ORDER");

        let o2 = order_dual_thumb_drags(0.2, 0.8, 0.9, 0.3).unwrap();
        assert_eq!(o2.low, 0.3);
        assert_eq!(o2.high, 0.9);
        assert_eq!(o2.action, "SWAP_OR_REJECT_CROSSING");

        assert_eq!(
            dual_thumb_drag_sequence(0.2, 0.4, 0.6, 0.9),
            Ok(ThumbFirst::HighThenLow)
        );
        assert_eq!(
            dual_thumb_drag_sequence(0.2, 0.8, 0.3, 0.7),
            Ok(ThumbFirst::LowThenHigh)
        );
        assert_eq!(
            order_dual_thumb_drags(f64::NAN, 0.5, 0.2, 0.8),
            Err("NON_FINITE_SLIDER_RATIO")
        );
    }

    #[test]
    fn action_builders_produce_valid_escaped_json() {
        let click = mouse_click_json("left", 1, 120, 340, "微信", 42);
        let v: serde_json::Value = serde_json::from_str(&click).unwrap();
        assert_eq!(v["type"], "mouse.click");
        assert_eq!(v["x"], 120);
        assert_eq!(v["targetApp"], "微信");

        let drag = mouse_drag_json("left", 10, 20, 110, 20, 12, "系统设置", 43);
        let v: serde_json::Value = serde_json::from_str(&drag).unwrap();
        assert_eq!(v["type"], "mouse.drag");
        assert_eq!(v["steps"], 12);

        let combo = key_combo_json(&["cmd", "a"], "微信", 44);
        let v: serde_json::Value = serde_json::from_str(&combo).unwrap();
        assert_eq!(v["keys"], serde_json::json!(["cmd", "a"]));

        let tap = key_tap_json("Return", "微信", 45);
        let v: serde_json::Value = serde_json::from_str(&tap).unwrap();
        assert_eq!(v["key"], "Return");

        let inp = text_input_json("line1\n\"line2\"", "clipboard_paste", "微信", 46);
        let v: serde_json::Value = serde_json::from_str(&inp).unwrap();
        assert_eq!(v["text"], "line1\n\"line2\"");
        assert_eq!(v["mode"], "clipboard_paste");
    }
}
