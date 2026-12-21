//! Pure WASM L0 chip implementing `appsdk-chip-wasm/v1` linear-memory ABI.
//! Ranks finite enabled scores against an immutable cold policy table (`threshold`,
//! optional `tie_break`, `min_margin`, `admit_code`). Zero host imports, zero
//! external dependencies, zero heap allocation on hot evaluation.

use std::alloc::{alloc, dealloc, Layout};

pub const ABI_VERSION: u32 = 1;
pub const ERR_INVALID_POINTER: i64 = -1;
pub const ERR_INVALID_TABLE: i64 = -2;
pub const ERR_INVALID_INPUT: i64 = -3;
pub const ERR_OUTPUT_TOO_SMALL: i64 = -4;
pub const ERR_RULE_REFUSED: i64 = -5;

const MAX_CANDIDATES: usize = 128;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum TieBreak {
    First,
    Last,
}

#[derive(Clone, Copy, Debug)]
struct Policy<'a> {
    threshold: f64,
    tie_break: TieBreak,
    min_margin: f64,
    admit_code: &'a str,
}

fn parse_table<'a>(table: &'a [u8]) -> Option<Policy<'a>> {
    if table.is_empty() {
        return None;
    }
    let text = std::str::from_utf8(table).ok()?;
    let mut threshold: Option<f64> = None;
    let mut tie_break: Option<TieBreak> = None;
    let mut min_margin: Option<f64> = None;
    let mut admit_code: Option<&'a str> = None;
    let mut seen_keys = [""; 8];
    let mut seen_len = 0usize;

    for raw in text.split('\n') {
        let line = raw.strip_suffix('\r').unwrap_or(raw);
        if line.trim().is_empty() {
            continue;
        }
        let (k, v) = line.split_once('=')?;
        if k.is_empty() || v.is_empty() || k.trim() != k || v.trim() != v {
            return None;
        }
        for &prev in &seen_keys[..seen_len] {
            if prev == k {
                return None;
            }
        }
        if seen_len >= seen_keys.len() {
            return None;
        }
        seen_keys[seen_len] = k;
        seen_len += 1;
        match k {
            "threshold" => {
                let t = v.parse::<f64>().ok()?;
                if !t.is_finite() {
                    return None;
                }
                threshold = Some(t);
            }
            "tie_break" => {
                tie_break = match v {
                    "first" => Some(TieBreak::First),
                    "last" => Some(TieBreak::Last),
                    _ => return None,
                };
            }
            "min_margin" => {
                let m = v.parse::<f64>().ok()?;
                if !m.is_finite() || m < 0.0 {
                    return None;
                }
                min_margin = Some(m);
            }
            "admit_code" => {
                if v.contains(':') || v.contains('\n') || v.contains('\r') {
                    return None;
                }
                admit_code = Some(v);
            }
            _ => return None,
        }
    }

    Some(Policy {
        threshold: threshold?,
        tie_break: tie_break.unwrap_or(TieBreak::First),
        min_margin: min_margin.unwrap_or(0.0),
        admit_code: admit_code.unwrap_or("ADMIT"),
    })
}

fn write_usize_decimal(mut n: usize, buf: &mut [u8; 20]) -> &[u8] {
    if n == 0 {
        buf[19] = b'0';
        return &buf[19..];
    }
    let mut pos = 20;
    while n > 0 {
        pos -= 1;
        buf[pos] = b'0' + (n % 10) as u8;
        n /= 10;
    }
    &buf[pos..]
}

/// Evaluates `<id>=<score|disabled>` candidate lines against `table` policy.
/// Writes `<admit_code>:<best_id>:<best_index>` into `out` without touching `out` on error.
pub fn eval_score_gate(table: &[u8], input: &[u8], out: &mut [u8]) -> i64 {
    let Some(policy) = parse_table(table) else {
        return ERR_INVALID_TABLE;
    };
    if input.is_empty() {
        return ERR_INVALID_INPUT;
    }
    let Ok(input_str) = std::str::from_utf8(input) else {
        return ERR_INVALID_INPUT;
    };

    let mut ids = [""; MAX_CANDIDATES];
    let mut seen_ids = 0usize;
    let mut best: Option<(&str, usize, f64)> = None;
    let mut second_best = f64::NEG_INFINITY;
    let mut enabled_count = 0usize;
    let mut idx = 0usize;

    for raw in input_str.split('\n') {
        let line = raw.strip_suffix('\r').unwrap_or(raw);
        if line.trim().is_empty() {
            continue;
        }
        let Some((id, val)) = line.split_once('=') else {
            return ERR_INVALID_INPUT;
        };
        if id.is_empty() || val.is_empty() || id.trim() != id || id.contains(':') {
            return ERR_INVALID_INPUT;
        }
        if seen_ids >= MAX_CANDIDATES {
            return ERR_INVALID_INPUT;
        }
        for &prev in &ids[..seen_ids] {
            if prev == id {
                return ERR_INVALID_INPUT;
            }
        }
        ids[seen_ids] = id;
        seen_ids += 1;

        if val != "disabled" {
            let Ok(score) = val.parse::<f64>() else {
                return ERR_INVALID_INPUT;
            };
            if !score.is_finite() {
                return ERR_INVALID_INPUT;
            }
            enabled_count += 1;
            match best {
                None => {
                    best = Some((id, idx, score));
                }
                Some((_, _, bscore)) => {
                    let take = match policy.tie_break {
                        TieBreak::First => score > bscore,
                        TieBreak::Last => score >= bscore,
                    };
                    if take {
                        second_best = bscore;
                        best = Some((id, idx, score));
                    } else if score > second_best {
                        second_best = score;
                    }
                }
            }
        }
        idx += 1;
    }

    if seen_ids == 0 {
        return ERR_INVALID_INPUT;
    }
    let Some((best_id, best_idx, best_score)) = best else {
        return ERR_RULE_REFUSED;
    };
    if best_score < policy.threshold {
        return ERR_RULE_REFUSED;
    }
    if enabled_count >= 2 && (best_score - second_best) < policy.min_margin {
        return ERR_RULE_REFUSED;
    }

    let mut idx_buf = [0u8; 20];
    let idx_bytes = write_usize_decimal(best_idx, &mut idx_buf);
    let code_bytes = policy.admit_code.as_bytes();
    let id_bytes = best_id.as_bytes();
    let total = code_bytes.len() + 1 + id_bytes.len() + 1 + idx_bytes.len();
    if total > out.len() {
        return ERR_OUTPUT_TOO_SMALL;
    }

    let mut pos = 0;
    out[pos..pos + code_bytes.len()].copy_from_slice(code_bytes);
    pos += code_bytes.len();
    out[pos] = b':';
    pos += 1;
    out[pos..pos + id_bytes.len()].copy_from_slice(id_bytes);
    pos += id_bytes.len();
    out[pos] = b':';
    pos += 1;
    out[pos..pos + idx_bytes.len()].copy_from_slice(idx_bytes);
    total as i64
}

#[cfg(target_arch = "wasm32")]
fn within_linear_memory(ptr: u32, len: u32) -> bool {
    if len == 0 {
        return true;
    }
    if ptr == 0 {
        return false;
    }
    let pages = core::arch::wasm32::memory_size(0) as u64;
    let mem_bytes = pages.saturating_mul(65_536);
    (ptr as u64).saturating_add(len as u64) <= mem_bytes
}

#[cfg(not(target_arch = "wasm32"))]
fn within_linear_memory(ptr: u32, len: u32) -> bool {
    len == 0 || ptr != 0
}

#[no_mangle]
pub extern "C" fn chip_abi_version() -> u32 {
    ABI_VERSION
}

#[no_mangle]
pub extern "C" fn chip_alloc(len: u32) -> u32 {
    if len == 0 {
        return 0;
    }
    let Ok(layout) = Layout::from_size_align(len as usize, 1) else {
        return 0;
    };
    let ptr = unsafe { alloc(layout) };
    if ptr.is_null() {
        0
    } else {
        ptr as u32
    }
}

#[no_mangle]
pub extern "C" fn chip_dealloc(ptr: u32, len: u32) {
    if ptr == 0 || len == 0 {
        return;
    }
    if let Ok(layout) = Layout::from_size_align(len as usize, 1) {
        unsafe { dealloc(ptr as *mut u8, layout) };
    }
}

#[no_mangle]
pub extern "C" fn chip_eval(
    table_ptr: u32,
    table_len: u32,
    input_ptr: u32,
    input_len: u32,
    out_cap_ptr: u32,
    out_cap_len: u32,
) -> i64 {
    if table_len == 0 {
        return ERR_INVALID_TABLE;
    }
    if input_len == 0 {
        return ERR_INVALID_INPUT;
    }
    if !within_linear_memory(table_ptr, table_len)
        || !within_linear_memory(input_ptr, input_len)
        || !within_linear_memory(out_cap_ptr, out_cap_len)
    {
        return ERR_INVALID_POINTER;
    }
    let table = unsafe { std::slice::from_raw_parts(table_ptr as *const u8, table_len as usize) };
    let input = unsafe { std::slice::from_raw_parts(input_ptr as *const u8, input_len as usize) };
    let mut empty_out: [u8; 0] = [];
    let out = if out_cap_len == 0 {
        &mut empty_out[..]
    } else {
        unsafe { std::slice::from_raw_parts_mut(out_cap_ptr as *mut u8, out_cap_len as usize) }
    };
    eval_score_gate(table, input, out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ranks_skips_disabled_and_respects_tie_break() {
        let input = b"slot0=disabled\nalpha=1.5\nbeta=1.5\ngamma=0.2\n";
        let mut out = [0u8; 64];
        let n1 = eval_score_gate(b"threshold=1.0\ntie_break=first\n", input, &mut out);
        assert_eq!(&out[..n1 as usize], b"ADMIT:alpha:1");
        let n2 = eval_score_gate(b"threshold=1.0\ntie_break=last\nadmit_code=PICK\n", input, &mut out);
        assert_eq!(&out[..n2 as usize], b"PICK:beta:2");
    }

    #[test]
    fn enforces_threshold_margin_and_fail_closed_without_mutation() {
        let mut out = [0xAAu8; 32];
        assert_eq!(eval_score_gate(b"threshold=2.0\n", b"a=1.5\nb=0.5\n", &mut out), ERR_RULE_REFUSED);
        assert_eq!(
            eval_score_gate(b"threshold=0.5\nmin_margin=0.4\n", b"a=1.0\nb=0.8\n", &mut out),
            ERR_RULE_REFUSED
        );
        assert_eq!(eval_score_gate(b"threshold=0.5\n", b"a=disabled\n", &mut out), ERR_RULE_REFUSED);
        assert_eq!(eval_score_gate(b"threshold=nan\n", b"a=1.0\n", &mut out), ERR_INVALID_TABLE);
        assert_eq!(eval_score_gate(b"threshold=0.5\n", b"a=inf\n", &mut out), ERR_INVALID_INPUT);
        assert_eq!(eval_score_gate(b"threshold=0.5\n", b"a=1\na=2\n", &mut out), ERR_INVALID_INPUT);
        assert!(out.iter().all(|&b| b == 0xAA));

        let mut tiny = [0x55u8; 4];
        assert_eq!(eval_score_gate(b"threshold=0.0\n", b"ok_btn=1.0\n", &mut tiny), ERR_OUTPUT_TOO_SMALL);
        assert!(tiny.iter().all(|&b| b == 0x55));
    }
}
