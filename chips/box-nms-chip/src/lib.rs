//! Pure WASM L0 chip implementing `appsdk-chip-wasm/v1` linear-memory ABI.
//! Performs window clipping, area filtering, and IoU NMS suppress/merge against
//! an immutable cold policy table (`iou_threshold`, optional `mode`, `min_area`,
//! `win`). Zero host imports, zero external dependencies, zero heap allocation on
//! hot evaluation.

use std::alloc::{alloc, dealloc, Layout};

pub const ABI_VERSION: u32 = 1;
pub const ERR_INVALID_POINTER: i64 = -1;
pub const ERR_INVALID_TABLE: i64 = -2;
pub const ERR_INVALID_INPUT: i64 = -3;
pub const ERR_OUTPUT_TOO_SMALL: i64 = -4;
pub const ERR_RULE_REFUSED: i64 = -5;

const MAX_BOXES: usize = 64;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum NmsMode {
    Suppress,
    Merge,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct BBox {
    x: i32,
    y: i32,
    w: i32,
    h: i32,
}

impl BBox {
    fn area(self) -> i64 {
        (self.w.max(0) as i64) * (self.h.max(0) as i64)
    }

    fn iou(self, other: Self) -> f64 {
        let ix1 = self.x.max(other.x);
        let iy1 = self.y.max(other.y);
        let ix2 = (self.x + self.w).min(other.x + other.w);
        let iy2 = (self.y + self.h).min(other.y + other.h);
        if ix2 <= ix1 || iy2 <= iy1 {
            return 0.0;
        }
        let inter = (ix2 - ix1) as f64 * (iy2 - iy1) as f64;
        let union = self.area() as f64 + other.area() as f64 - inter;
        if union <= 0.0 {
            0.0
        } else {
            inter / union
        }
    }

    fn union(self, other: Self) -> Self {
        let x1 = self.x.min(other.x);
        let y1 = self.y.min(other.y);
        let x2 = (self.x + self.w).max(other.x + other.w);
        let y2 = (self.y + self.h).max(other.y + other.h);
        Self {
            x: x1,
            y: y1,
            w: x2 - x1,
            h: y2 - y1,
        }
    }

    fn clip(self, win: Self) -> Option<Self> {
        let x1 = self.x.max(win.x);
        let y1 = self.y.max(win.y);
        let x2 = (self.x + self.w).min(win.x + win.w);
        let y2 = (self.y + self.h).min(win.y + win.h);
        if x2 <= x1 || y2 <= y1 {
            None
        } else {
            Some(Self {
                x: x1,
                y: y1,
                w: x2 - x1,
                h: y2 - y1,
            })
        }
    }
}

#[derive(Clone, Copy, Debug)]
struct Policy {
    iou_threshold: f64,
    mode: NmsMode,
    min_area: i64,
    win: Option<BBox>,
}

fn parse_win(s: &str) -> Option<BBox> {
    let mut it = s.split(',');
    let x = it.next()?.parse::<i32>().ok()?;
    let y = it.next()?.parse::<i32>().ok()?;
    let w = it.next()?.parse::<i32>().ok()?;
    let h = it.next()?.parse::<i32>().ok()?;
    if it.next().is_some() || w <= 0 || h <= 0 {
        return None;
    }
    Some(BBox { x, y, w, h })
}

fn parse_table(table: &[u8]) -> Option<Policy> {
    if table.is_empty() {
        return None;
    }
    let text = std::str::from_utf8(table).ok()?;
    let mut iou_threshold: Option<f64> = None;
    let mut mode: Option<NmsMode> = None;
    let mut min_area: Option<i64> = None;
    let mut win: Option<BBox> = None;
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
            "iou_threshold" => {
                let t = v.parse::<f64>().ok()?;
                if !t.is_finite() || t <= 0.0 || t > 1.0 {
                    return None;
                }
                iou_threshold = Some(t);
            }
            "mode" => {
                mode = match v {
                    "suppress" => Some(NmsMode::Suppress),
                    "merge" => Some(NmsMode::Merge),
                    _ => return None,
                };
            }
            "min_area" => {
                let a = v.parse::<i64>().ok()?;
                if a < 1 {
                    return None;
                }
                min_area = Some(a);
            }
            "win" => {
                win = Some(parse_win(v)?);
            }
            _ => return None,
        }
    }

    Some(Policy {
        iou_threshold: iou_threshold?,
        mode: mode.unwrap_or(NmsMode::Suppress),
        min_area: min_area.unwrap_or(1),
        win,
    })
}

fn push_bytes(out: &mut [u8], pos: &mut usize, bytes: &[u8]) -> bool {
    if *pos + bytes.len() > out.len() {
        return false;
    }
    out[*pos..*pos + bytes.len()].copy_from_slice(bytes);
    *pos += bytes.len();
    true
}

fn push_i32(out: &mut [u8], pos: &mut usize, val: i32) -> bool {
    let mut buf = [0u8; 12];
    let mut n = val as i64;
    let neg = n < 0;
    if neg {
        n = -n;
    }
    let mut i = buf.len();
    if n == 0 {
        i -= 1;
        buf[i] = b'0';
    } else {
        while n > 0 {
            i -= 1;
            buf[i] = b'0' + (n % 10) as u8;
            n /= 10;
        }
    }
    if neg {
        i -= 1;
        buf[i] = b'-';
    }
    push_bytes(out, pos, &buf[i..])
}

#[derive(Clone, Copy)]
struct BoxItem<'a> {
    id: &'a str,
    priority: f64,
    bbox: BBox,
    orig_idx: usize,
}

/// Evaluates `<id>,<priority>,<x>,<y>,<w>,<h>` lines against `table` NMS policy.
/// In `suppress` mode writes `id1,id2,...`; in `merge` mode writes `id1:x,y,w,h;...`.
/// Never mutates `out` on error or refusal.
pub fn eval_box_nms(table: &[u8], input: &[u8], out: &mut [u8]) -> i64 {
    let Some(policy) = parse_table(table) else {
        return ERR_INVALID_TABLE;
    };
    if input.is_empty() {
        return ERR_INVALID_INPUT;
    }
    let Ok(input_str) = std::str::from_utf8(input) else {
        return ERR_INVALID_INPUT;
    };

    let empty = BoxItem {
        id: "",
        priority: 0.0,
        bbox: BBox { x: 0, y: 0, w: 0, h: 0 },
        orig_idx: 0,
    };
    let mut items = [empty; MAX_BOXES];
    let mut count = 0usize;
    let mut total_parsed = 0usize;

    for raw in input_str.split('\n') {
        let line = raw.strip_suffix('\r').unwrap_or(raw);
        if line.trim().is_empty() {
            continue;
        }
        let mut it = line.split(',');
        let (Some(id), Some(pr_s), Some(x_s), Some(y_s), Some(w_s), Some(h_s), None) =
            (it.next(), it.next(), it.next(), it.next(), it.next(), it.next(), it.next())
        else {
            return ERR_INVALID_INPUT;
        };
        if id.is_empty() || id.trim() != id || id.contains(':') || id.contains(';') {
            return ERR_INVALID_INPUT;
        }
        let (Ok(priority), Ok(x), Ok(y), Ok(w), Ok(h)) = (
            pr_s.parse::<f64>(),
            x_s.parse::<i32>(),
            y_s.parse::<i32>(),
            w_s.parse::<i32>(),
            h_s.parse::<i32>(),
        ) else {
            return ERR_INVALID_INPUT;
        };
        if !priority.is_finite() || w <= 0 || h <= 0 || total_parsed >= MAX_BOXES {
            return ERR_INVALID_INPUT;
        }
        total_parsed += 1;

        let mut bb = BBox { x, y, w, h };
        if let Some(win) = policy.win {
            let Some(clipped) = bb.clip(win) else {
                continue;
            };
            bb = clipped;
        }
        if bb.area() < policy.min_area {
            continue;
        }
        items[count] = BoxItem {
            id,
            priority,
            bbox: bb,
            orig_idx: total_parsed - 1,
        };
        count += 1;
    }

    if total_parsed == 0 {
        return ERR_INVALID_INPUT;
    }
    if count == 0 {
        return ERR_RULE_REFUSED;
    }

    // Insertion sort by priority desc, stable on orig_idx asc (zero allocation).
    for i in 1..count {
        let cur = items[i];
        let mut j = i;
        while j > 0
            && (cur.priority > items[j - 1].priority
                || (cur.priority == items[j - 1].priority && cur.orig_idx < items[j - 1].orig_idx))
        {
            items[j] = items[j - 1];
            j -= 1;
        }
        items[j] = cur;
    }

    let mut kept = [empty; MAX_BOXES];
    let mut kept_count = 0usize;
    for i in 0..count {
        let cand = items[i];
        let mut hit_idx: Option<usize> = None;
        for (ki, k) in kept[..kept_count].iter().enumerate() {
            if cand.bbox.iou(k.bbox) >= policy.iou_threshold {
                hit_idx = Some(ki);
                break;
            }
        }
        match (hit_idx, policy.mode) {
            (None, _) => {
                kept[kept_count] = cand;
                kept_count += 1;
            }
            (Some(_), NmsMode::Suppress) => {}
            (Some(ki), NmsMode::Merge) => {
                kept[ki].bbox = kept[ki].bbox.union(cand.bbox);
            }
        }
    }

    if kept_count == 0 {
        return ERR_RULE_REFUSED;
    }

    // Compute exact required length first so `out` stays untouched on ERR_OUTPUT_TOO_SMALL.
    let mut tmp = [0u8; 2048];
    let mut pos = 0usize;
    for (i, item) in kept[..kept_count].iter().enumerate() {
        let sep = match policy.mode {
            NmsMode::Suppress => b",".as_slice(),
            NmsMode::Merge => b";".as_slice(),
        };
        if i > 0 && !push_bytes(&mut tmp, &mut pos, sep) {
            return ERR_OUTPUT_TOO_SMALL;
        }
        if !push_bytes(&mut tmp, &mut pos, item.id.as_bytes()) {
            return ERR_OUTPUT_TOO_SMALL;
        }
        if policy.mode == NmsMode::Merge {
            if !push_bytes(&mut tmp, &mut pos, b":")
                || !push_i32(&mut tmp, &mut pos, item.bbox.x)
                || !push_bytes(&mut tmp, &mut pos, b",")
                || !push_i32(&mut tmp, &mut pos, item.bbox.y)
                || !push_bytes(&mut tmp, &mut pos, b",")
                || !push_i32(&mut tmp, &mut pos, item.bbox.w)
                || !push_bytes(&mut tmp, &mut pos, b",")
                || !push_i32(&mut tmp, &mut pos, item.bbox.h)
            {
                return ERR_OUTPUT_TOO_SMALL;
            }
        }
    }
    if pos > out.len() {
        return ERR_OUTPUT_TOO_SMALL;
    }
    out[..pos].copy_from_slice(&tmp[..pos]);
    pos as i64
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
    eval_box_nms(table, input, out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn suppresses_and_merges_by_cold_table() {
        let input = b"b1,2.0,10,10,100,40\nb2,1.0,20,10,100,40\nb3,0.5,300,300,40,40\n";
        let mut out = [0u8; 128];
        let n1 = eval_box_nms(b"iou_threshold=0.5\nmode=suppress\n", input, &mut out);
        assert_eq!(&out[..n1 as usize], b"b1,b3");
        let n2 = eval_box_nms(b"iou_threshold=0.5\nmode=merge\n", input, &mut out);
        assert_eq!(&out[..n2 as usize], b"b1:10,10,110,40;b3:300,300,40,40");
    }

    #[test]
    fn clips_filters_and_fails_closed_without_mutation() {
        let mut out = [0xAAu8; 32];
        assert_eq!(
            eval_box_nms(b"iou_threshold=0.5\nwin=0,0,50,50\nmin_area=500\n", b"outside,1,100,100,20,20\n", &mut out),
            ERR_RULE_REFUSED
        );
        assert_eq!(eval_box_nms(b"iou_threshold=1.5\n", b"a,1,0,0,10,10\n", &mut out), ERR_INVALID_TABLE);
        assert_eq!(eval_box_nms(b"iou_threshold=0.5\n", b"a,1,0,0,0,10\n", &mut out), ERR_INVALID_INPUT);
        assert!(out.iter().all(|&b| b == 0xAA));

        let mut tiny = [0x55u8; 3];
        assert_eq!(eval_box_nms(b"iou_threshold=0.5\n", b"long_box_id,1,0,0,10,10\n", &mut tiny), ERR_OUTPUT_TOO_SMALL);
        assert!(tiny.iter().all(|&b| b == 0x55));
    }
}
