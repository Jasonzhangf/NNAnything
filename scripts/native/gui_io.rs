//! Edge IO adapters for `nn-gui` (the ONLY module allowed to perform OS/file/network/subprocess IO).
//!
//! All L0/L1/L2 circuits remain strictly pure (`Effect::Pure`). This module owns:
//! 1. `GuiPaths` — environment-overridable path resolution mirroring `playground/computer-use/lib/paths.py`.
//! 2. `load_png_rgb` & `capture_desktop_readonly` — PNG decoding and RAII `TempScreenshot` capture.
//! 3. `OcrToken` & `run_ocr_frame` — macOS Vision OCR subprocess adapter (`ocr_frame`).
//! 4. `VitClient` — proxy-free direct HTTP/1.1 `TcpStream` DINOv2 client (`max_workers=1`) with SHA-256 cache.
//! 5. `ModelBundle` — startup loader/cache for NNBIN001 weights, PCA models, and threshold tables.

use std::collections::HashMap;
use std::env;
use std::fs;
use std::io::{Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use crate::gui_tables::{
    FLAT_DEFAULT_MODEL, FLAT_DEFAULT_PCA, FLAT_DEFAULT_THRESHOLDS, FLAT_WECHAT_MODEL,
    HIER_POLICY_V4, ITEM2_V2_EXT_WIDGETS_MODEL, ITEM2_V2_EXT_WIDGETS_THRESHOLDS, ITEM2_V2_PCA_PATH,
    ITEM2_V2_WIDGET_STATE_MODEL, ITEM2_V2_WIDGET_STATE_THRESHOLDS, RELAY_POLICY_V1,
    SLIDER_POLICY_V1,
};
use crate::json::{escape_json_str, parse_json, JsonVal};
use crate::l0_encode::PcaModel;
use crate::l0_geom::BBox;
use crate::l0_ocr::OcrItem;
use crate::l0_pixel::{decode_png_rgb, square_pad_png_bytes, OwnedRgbImage, RgbImage};
use crate::l0_score::{parse_thresholds_json, ThresholdMap};
use crate::nnbin::{decode_nnbin, Model, HIDDEN_DIM, INPUT_DIM, OUTPUT_DIM};

pub const DEFAULT_VIT_URL: &str = "http://127.0.0.1:8787/v1/infer";
pub const DEFAULT_TERMINAL_MAC_HOME: &str = "/Volumes/extension/terminal-mac";
pub const DEFAULT_VIT_PAD: i32 = 2;
pub const DEFAULT_VIT_BG: u8 = 245;
pub const VIT_DIM: usize = 384;
const DEFAULT_HTTP_TIMEOUT_SECS: u64 = 30;
const MAX_HTTP_RESPONSE_BYTES: usize = 16 * 1024 * 1024;
static TMP_SEQ: AtomicU64 = AtomicU64::new(0);

// =====================================================================
// 1. Path Resolution (`GuiPaths`)
// =====================================================================

#[derive(Clone, Debug)]
pub struct GuiPaths {
    pub repo_root: PathBuf,
    pub samples_root: PathBuf,
    pub weights_root: PathBuf,
    pub results_root: PathBuf,
    pub ocr_bin: PathBuf,
    pub ocr_cache_path: PathBuf,
    pub vit_cache_path: PathBuf,
    pub terminal_mac_home: PathBuf,
    pub terminal_mac_bin: PathBuf,
    pub vit_url: String,
    pub tmp_dir: PathBuf,
}

impl GuiPaths {
    /// Discover paths from environment variables matching `playground/computer-use/lib/paths.py`.
    pub fn from_env() -> Self {
        let repo_root = discover_repo_root();
        Self::from_repo_root(repo_root)
    }

    pub fn from_repo_root(repo_root: PathBuf) -> Self {
        let samples_root = env_path("NN_CU_SAMPLES_ROOT")
            .unwrap_or_else(|| repo_root.join("training").join("samples").join("computer-use"));
        let weights_root = env_path("NN_CU_WEIGHTS_ROOT")
            .unwrap_or_else(|| repo_root.join("training").join("weights").join("computer-use"));
        let results_root = env_path("NN_CU_RESULTS_ROOT")
            .unwrap_or_else(|| repo_root.join("training").join("results").join("computer-use"));
        let caches_dir = samples_root.join("caches");
        let ocr_bin = env_path("NN_CU_OCR_BIN").unwrap_or_else(|| caches_dir.join("ocr_frame"));
        let ocr_cache_path = caches_dir.join("ocr_cache.json");
        let vit_cache_path = caches_dir.join("vit_cache.json");
        let terminal_mac_home = env_path("TERMINAL_MAC_HOME")
            .unwrap_or_else(|| PathBuf::from(DEFAULT_TERMINAL_MAC_HOME));
        let terminal_mac_bin = env_path("TERMINAL_MAC_BIN").unwrap_or_else(discover_terminal_mac_bin);
        let vit_url = env::var("NN_CU_VIT_URL")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| DEFAULT_VIT_URL.to_string());
        let tmp_dir = discover_tmp_dir(&repo_root, &results_root);

        Self {
            repo_root,
            samples_root,
            weights_root,
            results_root,
            ocr_bin,
            ocr_cache_path,
            vit_cache_path,
            terminal_mac_home,
            terminal_mac_bin,
            vit_url,
            tmp_dir,
        }
    }

    pub fn resolve_repo_path(&self, rel_or_abs: impl AsRef<Path>) -> PathBuf {
        let p = rel_or_abs.as_ref();
        if p.is_absolute() {
            p.to_path_buf()
        } else {
            self.repo_root.join(p)
        }
    }

    pub fn resolve_weight(&self, rel_or_abs: impl AsRef<Path>) -> PathBuf {
        let p = rel_or_abs.as_ref();
        if p.is_absolute() {
            p.to_path_buf()
        } else {
            self.weights_root.join(p)
        }
    }

    pub fn resolve_sample(&self, rel_or_abs: impl AsRef<Path>) -> PathBuf {
        let p = rel_or_abs.as_ref();
        if p.is_absolute() {
            p.to_path_buf()
        } else {
            self.samples_root.join(p)
        }
    }

    pub fn resolve_result(&self, rel_or_abs: impl AsRef<Path>) -> PathBuf {
        let p = rel_or_abs.as_ref();
        if p.is_absolute() {
            p.to_path_buf()
        } else {
            self.results_root.join(p)
        }
    }
}

fn env_path(name: &str) -> Option<PathBuf> {
    env::var_os(name)
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
}

fn is_repo_root(dir: &Path) -> bool {
    dir.join("playground").join("computer-use").is_dir()
        || dir.join("training").join("weights").join("computer-use").is_dir()
}

fn walk_for_repo_root(start: &Path) -> Option<PathBuf> {
    let mut cur = Some(start);
    for _ in 0..8 {
        let dir = cur?;
        if is_repo_root(dir) {
            return Some(dir.to_path_buf());
        }
        cur = dir.parent();
    }
    None
}

fn discover_repo_root() -> PathBuf {
    if let Some(p) = env_path("NN_CU_REPO_ROOT") {
        return p;
    }
    if let Ok(exe) = env::current_exe() {
        if let Some(parent) = exe.parent() {
            if let Some(found) = walk_for_repo_root(parent) {
                return found;
            }
        }
    }
    if let Ok(cwd) = env::current_dir() {
        if let Some(found) = walk_for_repo_root(&cwd) {
            return found;
        }
        return cwd;
    }
    PathBuf::from(".")
}

fn discover_terminal_mac_bin() -> PathBuf {
    if let Some(path_var) = env::var_os("PATH") {
        for dir in env::split_paths(&path_var) {
            let cand = dir.join("terminal-mac");
            if cand.is_file() {
                return cand;
            }
        }
    }
    if let Some(home) = env_path("HOME") {
        let cand = home.join(".local").join("bin").join("terminal-mac");
        if cand.is_file() {
            return cand;
        }
    }
    PathBuf::from("terminal-mac")
}

fn discover_tmp_dir(repo_root: &Path, results_root: &Path) -> PathBuf {
    if let Some(p) = env_path("NN_CU_TMP_DIR") {
        return p;
    }
    let playground = Path::new("/Volumes/extension/playground");
    if playground.is_dir() {
        if repo_root.starts_with("/Volumes/extension") {
            return results_root.join("_runtime_tmp");
        }
        return playground.join("nn-gui-tmp");
    }
    if results_root.exists() {
        return results_root.join("_runtime_tmp");
    }
    env::temp_dir()
}

// =====================================================================
// 2. PNG & Read-Only Screenshot IO
// =====================================================================

/// Read a PNG file from disk and decode it into packed 8-bit RGB via `l0_pixel::decode_png_rgb`.
pub fn load_png_rgb(path: &Path) -> Result<OwnedRgbImage, String> {
    let bytes = fs::read(path).map_err(|e| format!("failed to read PNG {}: {e}", path.display()))?;
    decode_png_rgb(&bytes).map_err(|e| format!("failed to decode PNG {}: {e}", path.display()))
}

/// RAII handle for a temporary screenshot file; deletes the file deterministically on drop.
#[derive(Debug)]
pub struct TempScreenshot {
    path: PathBuf,
    cleanup: bool,
}

impl TempScreenshot {
    pub fn from_path(path: PathBuf) -> Self {
        Self {
            path,
            cleanup: true,
        }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn load_rgb(&self) -> Result<OwnedRgbImage, String> {
        load_png_rgb(&self.path)
    }

    /// Disarm automatic deletion and return the owned path.
    pub fn keep(mut self) -> PathBuf {
        self.cleanup = false;
        self.path.clone()
    }
}

impl Drop for TempScreenshot {
    fn drop(&mut self) {
        if self.cleanup {
            let _ = fs::remove_file(&self.path);
        }
    }
}

fn create_unique_temp_png(dir: &Path) -> Result<TempScreenshot, String> {
    fs::create_dir_all(dir)
        .map_err(|e| format!("failed to create screenshot tmp dir {}: {e}", dir.display()))?;
    let pid = std::process::id();
    for _ in 0..64 {
        let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let path = dir.join(format!("nnsvc-{pid}-{seq}-{nanos}.png"));
        match fs::OpenOptions::new().write(true).create_new(true).open(&path) {
            Ok(_) => return Ok(TempScreenshot::from_path(path)),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => {
                return Err(format!(
                    "failed to reserve temp screenshot {}: {e}",
                    path.display()
                ));
            }
        }
    }
    Err(format!(
        "failed to allocate unique temp screenshot in {}",
        dir.display()
    ))
}

/// Capture a read-only desktop screenshot via `terminal-mac action default screenshot --output <tmp>`.
/// Returns a `TempScreenshot` whose `Drop` deletes the temporary PNG deterministically.
pub fn capture_desktop_readonly(paths: &GuiPaths) -> Result<TempScreenshot, String> {
    let shot = create_unique_temp_png(&paths.tmp_dir)?;
    let output = Command::new(&paths.terminal_mac_bin)
        .args(["action", "default", "screenshot", "--output"])
        .arg(shot.path())
        .env("TERMINAL_MAC_HOME", &paths.terminal_mac_home)
        .output()
        .map_err(|e| {
            format!(
                "failed to spawn screenshot binary {}: {e}",
                paths.terminal_mac_bin.display()
            )
        })?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!(
            "screenshot failed ({}): {}",
            output.status,
            stderr.trim()
        ));
    }
    let meta = fs::metadata(shot.path())
        .map_err(|e| format!("screenshot output missing {}: {e}", shot.path().display()))?;
    if meta.len() == 0 {
        return Err(format!(
            "screenshot output is empty: {}",
            shot.path().display()
        ));
    }
    Ok(shot)
}

// =====================================================================
// 3. macOS Vision OCR Subprocess Adapter
// =====================================================================

#[derive(Clone, Debug, PartialEq)]
pub struct OcrToken {
    pub text: String,
    pub bbox: BBox,
    pub cx: f64,
    pub cy: f64,
    pub conf: f64,
}

/// Borrow a slice of owned `OcrToken`s as zero-copy `l0_ocr::OcrItem` views.
pub fn as_items(tokens: &[OcrToken]) -> Vec<OcrItem<'_>> {
    tokens
        .iter()
        .map(|t| OcrItem {
            text: t.text.as_str(),
            bbox: t.bbox,
            cx: t.cx,
            cy: t.cy,
            conf: t.conf,
        })
        .collect()
}

/// Parse `ocr_frame` stdout JSON into `Vec<OcrToken>`.
/// Accepts both the standard `ocr_frame` object (`{"items": [...]}`) and a raw JSON array (`[...]`).
pub fn parse_ocr_json(json_str: &str) -> Result<Vec<OcrToken>, String> {
    let root = parse_json(json_str).map_err(|_| "OCR_JSON_PARSE_ERROR".to_string())?;
    let arr = if let Some(items) = root.field("items").and_then(JsonVal::as_arr) {
        items
    } else if let Some(items) = root.as_arr() {
        items
    } else {
        return Err("OCR_JSON_MISSING_ITEMS_ARRAY".to_string());
    };

    let mut out = Vec::with_capacity(arr.len());
    for (idx, val) in arr.iter().enumerate() {
        let obj = val
            .as_obj()
            .ok_or_else(|| format!("OCR_ITEM_NOT_OBJECT[{idx}]"))?;
        let text = obj
            .get("text")
            .and_then(JsonVal::as_str)
            .ok_or_else(|| format!("OCR_ITEM_MISSING_TEXT[{idx}]"))?
            .to_string();
        let x = obj
            .get("x")
            .and_then(JsonVal::as_f64)
            .ok_or_else(|| format!("OCR_ITEM_MISSING_X[{idx}]"))?;
        let y = obj
            .get("y")
            .and_then(JsonVal::as_f64)
            .ok_or_else(|| format!("OCR_ITEM_MISSING_Y[{idx}]"))?;
        let w = obj
            .get("width")
            .or_else(|| obj.get("w"))
            .and_then(JsonVal::as_f64)
            .ok_or_else(|| format!("OCR_ITEM_MISSING_WIDTH[{idx}]"))?;
        let h = obj
            .get("height")
            .or_else(|| obj.get("h"))
            .and_then(JsonVal::as_f64)
            .ok_or_else(|| format!("OCR_ITEM_MISSING_HEIGHT[{idx}]"))?;
        let cx = obj
            .get("cx")
            .and_then(JsonVal::as_f64)
            .unwrap_or(x + w / 2.0);
        let cy = obj
            .get("cy")
            .and_then(JsonVal::as_f64)
            .unwrap_or(y + h / 2.0);
        let conf = obj
            .get("confidence")
            .or_else(|| obj.get("conf"))
            .and_then(JsonVal::as_f64)
            .unwrap_or(0.0);
        if ![x, y, w, h, cx, cy, conf].iter().all(|v| v.is_finite()) {
            return Err(format!("OCR_ITEM_NON_FINITE_NUMBER[{idx}]"));
        }
        out.push(OcrToken {
            text,
            bbox: BBox::new(x.round() as i32, y.round() as i32, w.round() as i32, h.round() as i32),
            cx,
            cy,
            conf,
        });
    }
    Ok(out)
}

/// Spawn `ocr_frame <image_path>` and parse its JSON output into `Vec<OcrToken>`.
pub fn run_ocr_frame(ocr_bin: &Path, image_path: &Path) -> Result<Vec<OcrToken>, String> {
    let output = Command::new(ocr_bin)
        .arg(image_path)
        .output()
        .map_err(|e| format!("failed to spawn ocr_frame {}: {e}", ocr_bin.display()))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!(
            "ocr_frame failed ({}) on {}: {}",
            output.status,
            image_path.display(),
            stderr.trim()
        ));
    }
    let stdout = std::str::from_utf8(&output.stdout)
        .map_err(|e| format!("ocr_frame produced invalid UTF-8: {e}"))?;
    parse_ocr_json(stdout)
}

// =====================================================================
// 4. Pure-Rust Base64 & Proxy-Free DINOv2 HTTP Client
// =====================================================================

const B64_TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/// Standard RFC 4648 Base64 encoder (zero external crates).
pub fn base64_encode(input: &[u8]) -> String {
    if input.is_empty() {
        return String::new();
    }
    let mut out = String::with_capacity(((input.len() + 2) / 3) * 4);
    let chunks = input.chunks_exact(3);
    let rem = chunks.remainder();
    for c in chunks {
        let n = ((c[0] as u32) << 16) | ((c[1] as u32) << 8) | (c[2] as u32);
        out.push(B64_TABLE[((n >> 18) & 0x3f) as usize] as char);
        out.push(B64_TABLE[((n >> 12) & 0x3f) as usize] as char);
        out.push(B64_TABLE[((n >> 6) & 0x3f) as usize] as char);
        out.push(B64_TABLE[(n & 0x3f) as usize] as char);
    }
    match rem.len() {
        1 => {
            let n = (rem[0] as u32) << 16;
            out.push(B64_TABLE[((n >> 18) & 0x3f) as usize] as char);
            out.push(B64_TABLE[((n >> 12) & 0x3f) as usize] as char);
            out.push('=');
            out.push('=');
        }
        2 => {
            let n = ((rem[0] as u32) << 16) | ((rem[1] as u32) << 8);
            out.push(B64_TABLE[((n >> 18) & 0x3f) as usize] as char);
            out.push(B64_TABLE[((n >> 12) & 0x3f) as usize] as char);
            out.push(B64_TABLE[((n >> 6) & 0x3f) as usize] as char);
            out.push('=');
        }
        _ => {}
    }
    out
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct ParsedUrl {
    host: String,
    host_header: String,
    port: u16,
    path: String,
}

fn parse_http_url(url: &str) -> Result<ParsedUrl, String> {
    let rest = url
        .strip_prefix("http://")
        .ok_or_else(|| format!("unsupported ViT URL scheme (expected http://): {url}"))?;
    let (authority, path) = match rest.find('/') {
        Some(i) => (&rest[..i], &rest[i..]),
        None => (rest, "/"),
    };
    if authority.is_empty() {
        return Err(format!("missing host in URL: {url}"));
    }
    let (host, port) = if let Some(after_open) = authority.strip_prefix('[') {
        let close = after_open
            .find(']')
            .ok_or_else(|| format!("unterminated IPv6 host in URL: {url}"))?;
        let h = &after_open[..close];
        let tail = &after_open[close + 1..];
        let p = if tail.is_empty() {
            80u16
        } else if let Some(port_str) = tail.strip_prefix(':') {
            port_str
                .parse::<u16>()
                .map_err(|_| format!("invalid port in URL: {url}"))?
        } else {
            return Err(format!("invalid authority in URL: {url}"));
        };
        (h.to_string(), p)
    } else if let Some(colon) = authority.rfind(':') {
        let h = &authority[..colon];
        let p = authority[colon + 1..]
            .parse::<u16>()
            .map_err(|_| format!("invalid port in URL: {url}"))?;
        (h.to_string(), p)
    } else {
        (authority.to_string(), 80u16)
    };
    if host.is_empty() {
        return Err(format!("empty host in URL: {url}"));
    }
    Ok(ParsedUrl {
        host,
        host_header: authority.to_string(),
        port,
        path: path.to_string(),
    })
}

fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack
        .windows(needle.len())
        .position(|window| window == needle)
}

fn decode_chunked_body(raw: &[u8]) -> Result<Vec<u8>, String> {
    let mut pos = 0usize;
    let mut out = Vec::new();
    loop {
        let line_end_rel = find_subslice(&raw[pos..], b"\r\n")
            .ok_or_else(|| "malformed chunked response: missing chunk size CRLF".to_string())?;
        let line = std::str::from_utf8(&raw[pos..pos + line_end_rel])
            .map_err(|_| "malformed chunked response: non-UTF-8 chunk size".to_string())?;
        let size_hex = line.split(';').next().unwrap_or("").trim();
        let chunk_len = usize::from_str_radix(size_hex, 16)
            .map_err(|_| format!("malformed chunked response: invalid chunk size '{size_hex}'"))?;
        pos += line_end_rel + 2;
        if chunk_len == 0 {
            return Ok(out);
        }
        if pos + chunk_len > raw.len() {
            return Err("malformed chunked response: truncated chunk payload".to_string());
        }
        out.extend_from_slice(&raw[pos..pos + chunk_len]);
        pos += chunk_len;
        if raw.get(pos..pos + 2) != Some(b"\r\n") {
            return Err("malformed chunked response: missing trailing CRLF after chunk".to_string());
        }
        pos += 2;
    }
}

fn read_http_response(stream: &mut TcpStream) -> Result<(u16, Vec<u8>), String> {
    let mut buf = Vec::with_capacity(4096);
    let mut tmp = [0u8; 4096];
    let header_end = loop {
        if let Some(pos) = find_subslice(&buf, b"\r\n\r\n") {
            break pos;
        }
        if buf.len() > 64 * 1024 {
            return Err("HTTP response header exceeded 64 KiB".to_string());
        }
        let n = stream
            .read(&mut tmp)
            .map_err(|e| format!("HTTP read header error: {e}"))?;
        if n == 0 {
            return Err("unexpected EOF while reading HTTP response headers".to_string());
        }
        buf.extend_from_slice(&tmp[..n]);
    };

    let header_str = std::str::from_utf8(&buf[..header_end])
        .map_err(|_| "HTTP response header is not valid UTF-8".to_string())?;
    let mut lines = header_str.split("\r\n");
    let status_line = lines
        .next()
        .ok_or_else(|| "HTTP response missing status line".to_string())?;
    let status_code = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse::<u16>().ok())
        .ok_or_else(|| format!("malformed HTTP status line: {status_line}"))?;

    let mut content_length: Option<usize> = None;
    let mut is_chunked = false;
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            let key = k.trim().to_ascii_lowercase();
            let val = v.trim();
            if key == "content-length" {
                content_length = val.parse::<usize>().ok();
            } else if key == "transfer-encoding" && val.to_ascii_lowercase().contains("chunked") {
                is_chunked = true;
            }
        }
    }

    let body_start = header_end + 4;
    let mut raw_body = buf[body_start..].to_vec();
    if let Some(expected) = content_length {
        if expected > MAX_HTTP_RESPONSE_BYTES {
            return Err(format!("HTTP response Content-Length too large: {expected}"));
        }
        while raw_body.len() < expected {
            let n = stream
                .read(&mut tmp)
                .map_err(|e| format!("HTTP read body error: {e}"))?;
            if n == 0 {
                return Err(format!(
                    "truncated HTTP response body: expected {expected} bytes, got {}",
                    raw_body.len()
                ));
            }
            raw_body.extend_from_slice(&tmp[..n]);
        }
        raw_body.truncate(expected);
        return Ok((status_code, raw_body));
    }

    loop {
        if is_chunked {
            if let Ok(decoded) = decode_chunked_body(&raw_body) {
                return Ok((status_code, decoded));
            }
        }
        if raw_body.len() > MAX_HTTP_RESPONSE_BYTES {
            return Err("HTTP response body exceeded max limit".to_string());
        }
        let n = stream
            .read(&mut tmp)
            .map_err(|e| format!("HTTP read body error: {e}"))?;
        if n == 0 {
            break;
        }
        raw_body.extend_from_slice(&tmp[..n]);
    }

    let body = if is_chunked {
        decode_chunked_body(&raw_body)?
    } else {
        raw_body
    };
    Ok((status_code, body))
}

fn http_post_json_no_proxy(
    parsed: &ParsedUrl,
    json_body: &str,
    timeout: Duration,
) -> Result<Vec<u8>, String> {
    let addr = (parsed.host.as_str(), parsed.port)
        .to_socket_addrs()
        .map_err(|e| format!("failed to resolve {}:{}: {e}", parsed.host, parsed.port))?
        .next()
        .ok_or_else(|| format!("no socket address for {}:{}", parsed.host, parsed.port))?;
    let mut stream = TcpStream::connect_timeout(&addr, timeout)
        .map_err(|e| format!("ViT HTTP connect failed ({addr}): {e}"))?;
    let _ = stream.set_read_timeout(Some(timeout));
    let _ = stream.set_write_timeout(Some(timeout));

    let req = format!(
        "POST {} HTTP/1.1\r\nHost: {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        parsed.path,
        parsed.host_header,
        json_body.len(),
        json_body
    );
    stream
        .write_all(req.as_bytes())
        .map_err(|e| format!("ViT HTTP write failed: {e}"))?;
    stream
        .flush()
        .map_err(|e| format!("ViT HTTP flush failed: {e}"))?;

    let (status, body) = read_http_response(&mut stream)?;
    if !(200..300).contains(&status) {
        let snippet = String::from_utf8_lossy(&body[..body.len().min(200)]);
        return Err(format!("ViT HTTP {status}: {snippet}"));
    }
    Ok(body)
}

fn parse_embedding_384(val: &JsonVal) -> Result<[f64; VIT_DIM], String> {
    let arr = val
        .as_arr()
        .ok_or_else(|| "VIT_EMBEDDING_NOT_ARRAY".to_string())?;
    if arr.len() != VIT_DIM {
        return Err(format!(
            "VIT_EMBEDDING_DIM_MISMATCH: expected {VIT_DIM}, got {}",
            arr.len()
        ));
    }
    let mut out = [0.0f64; VIT_DIM];
    for (i, item) in arr.iter().enumerate() {
        let v = item
            .as_f64()
            .ok_or_else(|| format!("VIT_EMBEDDING_NON_NUMBER[{i}]"))?;
        if !v.is_finite() {
            return Err(format!("VIT_EMBEDDING_NON_FINITE[{i}]"));
        }
        out[i] = v;
    }
    Ok(out)
}

/// Proxy-free DINOv2-small HTTP client (`max_workers=1`) with SHA-256 keyed in-memory cache.
pub struct VitClient {
    url: String,
    timeout: Duration,
    cache: Mutex<HashMap<String, [f64; VIT_DIM]>>,
    hits: AtomicU64,
    misses: AtomicU64,
}

impl VitClient {
    pub fn new(url: impl Into<String>) -> Self {
        Self {
            url: url.into(),
            timeout: Duration::from_secs(DEFAULT_HTTP_TIMEOUT_SECS),
            cache: Mutex::new(HashMap::new()),
            hits: AtomicU64::new(0),
            misses: AtomicU64::new(0),
        }
    }

    pub fn with_timeout(mut self, timeout: Duration) -> Self {
        self.timeout = timeout;
        self
    }

    pub fn url(&self) -> &str {
        &self.url
    }

    pub fn cache_len(&self) -> usize {
        self.cache.lock().map(|g| g.len()).unwrap_or(0)
    }

    pub fn stats(&self) -> (u64, u64) {
        (
            self.hits.load(Ordering::Relaxed),
            self.misses.load(Ordering::Relaxed),
        )
    }

    pub fn fetch_from_cache_only(&self, sha256_key: &str) -> Option<[f64; VIT_DIM]> {
        let guard = self.cache.lock().ok()?;
        let found = guard.get(sha256_key).copied();
        if found.is_some() {
            self.hits.fetch_add(1, Ordering::Relaxed);
        }
        found
    }

    pub fn insert_cache(&self, sha256_key: String, embedding: [f64; VIT_DIM]) {
        if let Ok(mut guard) = self.cache.lock() {
            guard.insert(sha256_key, embedding);
        }
    }

    /// Load SHA-256 keyed embeddings from `vit_cache.json`.
    pub fn load_cache_json(&self, path: &Path) -> Result<usize, String> {
        let raw = fs::read_to_string(path)
            .map_err(|e| format!("failed to read ViT cache {}: {e}", path.display()))?;
        let root = parse_json(&raw).map_err(|_| "VIT_CACHE_JSON_PARSE_ERROR".to_string())?;
        let obj = root
            .as_obj()
            .ok_or_else(|| "VIT_CACHE_ROOT_NOT_OBJECT".to_string())?;
        let mut guard = self
            .cache
            .lock()
            .map_err(|_| "VIT_CACHE_LOCK_POISONED".to_string())?;
        let mut loaded = 0usize;
        for (k, v) in obj {
            let emb = parse_embedding_384(v)?;
            guard.insert(k.clone(), emb);
            loaded += 1;
        }
        Ok(loaded)
    }

    /// Atomically persist the in-memory cache as `vit_cache.json` (staging file + rename).
    pub fn save_cache_json(&self, path: &Path) -> Result<usize, String> {
        let snapshot: Vec<(String, [f64; VIT_DIM])> = {
            let guard = self
                .cache
                .lock()
                .map_err(|_| "VIT_CACHE_LOCK_POISONED".to_string())?;
            let mut items: Vec<_> = guard.iter().map(|(k, v)| (k.clone(), *v)).collect();
            items.sort_by(|a, b| a.0.cmp(&b.0));
            items
        };

        let mut out = String::with_capacity(snapshot.len() * 4800 + 2);
        out.push('{');
        for (i, (k, emb)) in snapshot.iter().enumerate() {
            if i > 0 {
                out.push(',');
            }
            out.push_str(&escape_json_str(k));
            out.push_str(":[");
            for (j, &v) in emb.iter().enumerate() {
                if j > 0 {
                    out.push(',');
                }
                out.push_str(&format!("{v}"));
            }
            out.push(']');
        }
        out.push('}');

        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("failed to create cache dir {}: {e}", parent.display()))?;
        }
        let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let staging = path.with_extension(format!("json.{}.{seq}.tmp", std::process::id()));
        let write_res = fs::write(&staging, out.as_bytes());
        if let Err(e) = write_res.and_then(|_| fs::rename(&staging, path)) {
            let _ = fs::remove_file(&staging);
            return Err(format!("failed to save ViT cache {}: {e}", path.display()));
        }
        Ok(snapshot.len())
    }

    /// Encode `bbox` as square-padded PNG, check SHA-256 cache, and POST directly on cache miss.
    pub fn fetch_embedding_rgb(
        &self,
        img: RgbImage<'_>,
        bbox: BBox,
        pad: i32,
        bg: u8,
    ) -> Result<[f64; VIT_DIM], String> {
        let (_, emb, _) = self.fetch_embedding_keyed(img, bbox, pad, bg)?;
        Ok(emb)
    }

    /// Same as `fetch_embedding_rgb`, also returning `(sha256_hex, embedding, cache_hit)`.
    pub fn fetch_embedding_keyed(
        &self,
        img: RgbImage<'_>,
        bbox: BBox,
        pad: i32,
        bg: u8,
    ) -> Result<(String, [f64; VIT_DIM], bool), String> {
        let (key, png_bytes) = square_pad_png_bytes(img, bbox, pad, bg)?;
        if let Some(cached) = self.fetch_from_cache_only(&key) {
            return Ok((key, cached, true));
        }
        self.misses.fetch_add(1, Ordering::Relaxed);
        let parsed = parse_http_url(&self.url)?;
        let b64 = base64_encode(&png_bytes);
        let payload = format!(
            "{{\"task\":\"feature\",\"service\":\"dinov2-small\",\"input\":{{\"image_base64\":\"{b64}\"}}}}"
        );
        let body = http_post_json_no_proxy(&parsed, &payload, self.timeout)?;
        let body_str = std::str::from_utf8(&body)
            .map_err(|_| "ViT HTTP response is not valid UTF-8".to_string())?;
        let root = parse_json(body_str).map_err(|_| "VIT_RESPONSE_JSON_PARSE_ERROR".to_string())?;
        let emb_val = root
            .field("embedding")
            .ok_or_else(|| "VIT_RESPONSE_MISSING_EMBEDDING".to_string())?;
        let emb = parse_embedding_384(emb_val)?;
        self.insert_cache(key.clone(), emb);
        Ok((key, emb, false))
    }

    /// Fetch embeddings sequentially (`max_workers=1`) with default service padding (`pad=2, bg=245`).
    pub fn batch_embeddings(
        &self,
        img: RgbImage<'_>,
        bboxes: &[BBox],
    ) -> Result<Vec<[f64; VIT_DIM]>, String> {
        self.batch_embeddings_with_pad(img, bboxes, DEFAULT_VIT_PAD, DEFAULT_VIT_BG)
    }

    /// Fetch embeddings sequentially (`max_workers=1`) with explicit square-pad parameters.
    pub fn batch_embeddings_with_pad(
        &self,
        img: RgbImage<'_>,
        bboxes: &[BBox],
        pad: i32,
        bg: u8,
    ) -> Result<Vec<[f64; VIT_DIM]>, String> {
        let mut out = Vec::with_capacity(bboxes.len());
        for &bbox in bboxes {
            out.push(self.fetch_embedding_rgb(img, bbox, pad, bg)?);
        }
        Ok(out)
    }
}

// =====================================================================
// 5. Startup Model Bundle Cache (`ModelBundle`)
// =====================================================================

#[derive(Clone, Debug)]
pub struct HierModelSet {
    pub coarse: Model,
    pub fine_input: Model,
    pub fine_button: Model,
    pub pca: PcaModel,
    pub thresholds: ThresholdMap,
}

#[derive(Clone, Debug)]
pub struct FlatModelSet {
    pub universal: Model,
    pub wechat: Model,
    pub pca: PcaModel,
    pub thresholds: ThresholdMap,
}

#[derive(Clone, Debug)]
pub struct Item2ModelSet {
    pub ext_widgets: Model,
    pub widget_state: Model,
    pub pca: PcaModel,
    pub ext_thresholds: ThresholdMap,
    pub state_thresholds: ThresholdMap,
}

#[derive(Clone, Debug)]
pub struct SliderModelSet {
    pub model: Model,
    pub pca: PcaModel,
    pub thresholds: ThresholdMap,
}

#[derive(Clone, Debug)]
pub struct CopyIconModelSet {
    pub model: Model,
    pub pca: PcaModel,
    pub thresholds: ThresholdMap,
}

#[derive(Clone, Debug)]
pub struct ModelBundle {
    pub weights_root: PathBuf,
    pub hier_v4: HierModelSet,
    pub flat: FlatModelSet,
    pub item2: Option<Item2ModelSet>,
    pub slider: Option<SliderModelSet>,
    pub copy_icon: Option<CopyIconModelSet>,
    pub warnings: Vec<String>,
}

fn load_nnbin_file(path: &Path) -> Result<Model, String> {
    let bytes =
        fs::read(path).map_err(|e| format!("failed to read nnbin {}: {e}", path.display()))?;
    let (model, _) =
        decode_nnbin(&bytes).map_err(|e| format!("failed to decode nnbin {}: {e}", path.display()))?;
    Ok(model)
}

fn load_pca_cached(
    cache: &mut HashMap<PathBuf, PcaModel>,
    path: &Path,
) -> Result<PcaModel, String> {
    if let Some(existing) = cache.get(path) {
        return Ok(existing.clone());
    }
    let raw = fs::read_to_string(path)
        .map_err(|e| format!("failed to read PCA {}: {e}", path.display()))?;
    let pca =
        PcaModel::from_json(&raw).map_err(|e| format!("failed to parse PCA {}: {e}", path.display()))?;
    cache.insert(path.to_path_buf(), pca.clone());
    Ok(pca)
}

fn load_thresholds_file(path: &Path) -> Result<ThresholdMap, String> {
    let raw = fs::read_to_string(path)
        .map_err(|e| format!("failed to read thresholds {}: {e}", path.display()))?;
    parse_thresholds_json(&raw)
        .map_err(|e| format!("failed to parse thresholds {}: {e}", path.display()))
}

fn load_item2_optional(
    paths: &GuiPaths,
    pca_cache: &mut HashMap<PathBuf, PcaModel>,
) -> Result<Item2ModelSet, String> {
    let ext_path = paths.resolve_weight(ITEM2_V2_EXT_WIDGETS_MODEL);
    let state_path = paths.resolve_weight(ITEM2_V2_WIDGET_STATE_MODEL);
    let pca_path = paths.resolve_weight(ITEM2_V2_PCA_PATH);
    let ext_thr_path = paths.resolve_weight(ITEM2_V2_EXT_WIDGETS_THRESHOLDS);
    let state_thr_path = paths.resolve_weight(ITEM2_V2_WIDGET_STATE_THRESHOLDS);
    Ok(Item2ModelSet {
        ext_widgets: load_nnbin_file(&ext_path)?,
        widget_state: load_nnbin_file(&state_path)?,
        pca: load_pca_cached(pca_cache, &pca_path)?,
        ext_thresholds: load_thresholds_file(&ext_thr_path)?,
        state_thresholds: load_thresholds_file(&state_thr_path)?,
    })
}

fn load_slider_optional(
    paths: &GuiPaths,
    pca_cache: &mut HashMap<PathBuf, PcaModel>,
) -> Result<SliderModelSet, String> {
    let model_path = paths.resolve_weight(SLIDER_POLICY_V1.model_path);
    let pca_path = paths.resolve_weight(SLIDER_POLICY_V1.pca_path);
    let thr_path = paths.resolve_weight(SLIDER_POLICY_V1.thresholds_path);
    Ok(SliderModelSet {
        model: load_nnbin_file(&model_path)?,
        pca: load_pca_cached(pca_cache, &pca_path)?,
        thresholds: load_thresholds_file(&thr_path)?,
    })
}

fn load_copy_icon_optional(
    paths: &GuiPaths,
    pca_cache: &mut HashMap<PathBuf, PcaModel>,
) -> Result<CopyIconModelSet, String> {
    let model_path = paths.resolve_weight(RELAY_POLICY_V1.copy_icon_model);
    let pca_path = paths.resolve_weight(RELAY_POLICY_V1.pca_path);
    let thr_path = paths.resolve_weight(RELAY_POLICY_V1.copy_icon_thresholds);
    Ok(CopyIconModelSet {
        model: load_nnbin_file(&model_path)?,
        pca: load_pca_cached(pca_cache, &pca_path)?,
        thresholds: load_thresholds_file(&thr_path)?,
    })
}

impl ModelBundle {
    /// Load all required (`hier_v4`, `flat`) and optional (`item2`, `slider`, `copy_icon`) assets once.
    /// Paths come directly from `crate::gui_tables` relative to `paths.weights_root`.
    pub fn load_all(paths: &GuiPaths) -> Result<Self, String> {
        let mut pca_cache: HashMap<PathBuf, PcaModel> = HashMap::new();
        let mut warnings = Vec::new();

        let hier_v4 = HierModelSet {
            coarse: load_nnbin_file(&paths.resolve_weight(HIER_POLICY_V4.coarse_model))?,
            fine_input: load_nnbin_file(&paths.resolve_weight(HIER_POLICY_V4.fine_input_model))?,
            fine_button: load_nnbin_file(&paths.resolve_weight(HIER_POLICY_V4.fine_button_model))?,
            pca: load_pca_cached(&mut pca_cache, &paths.resolve_weight(HIER_POLICY_V4.pca_path))?,
            thresholds: load_thresholds_file(
                &paths.resolve_weight(HIER_POLICY_V4.thresholds_path),
            )?,
        };

        let flat = FlatModelSet {
            universal: load_nnbin_file(&paths.resolve_weight(FLAT_DEFAULT_MODEL))?,
            wechat: load_nnbin_file(&paths.resolve_weight(FLAT_WECHAT_MODEL))?,
            pca: load_pca_cached(&mut pca_cache, &paths.resolve_weight(FLAT_DEFAULT_PCA))?,
            thresholds: load_thresholds_file(&paths.resolve_weight(FLAT_DEFAULT_THRESHOLDS))?,
        };

        let item2 = match load_item2_optional(paths, &mut pca_cache) {
            Ok(set) => Some(set),
            Err(e) => {
                warnings.push(format!("optional item2 unavailable: {e}"));
                None
            }
        };
        let slider = match load_slider_optional(paths, &mut pca_cache) {
            Ok(set) => Some(set),
            Err(e) => {
                warnings.push(format!("optional slider unavailable: {e}"));
                None
            }
        };
        let copy_icon = match load_copy_icon_optional(paths, &mut pca_cache) {
            Ok(set) => Some(set),
            Err(e) => {
                warnings.push(format!("optional copy_icon unavailable: {e}"));
                None
            }
        };

        Ok(Self {
            weights_root: paths.weights_root.clone(),
            hier_v4,
            flat,
            item2,
            slider,
            copy_icon,
            warnings,
        })
    }

    pub fn model_count(&self) -> usize {
        let mut count = 5; // hier_v4 (3) + flat (2)
        if self.item2.is_some() {
            count += 2;
        }
        if self.slider.is_some() {
            count += 1;
        }
        if self.copy_icon.is_some() {
            count += 1;
        }
        count
    }

    pub fn summary(&self) -> String {
        format!(
            "weightsRoot={} models={} dims={}->{}:{}->{} hier_v4=ok flat=ok item2={} slider={} copy_icon={} warnings={}",
            self.weights_root.display(),
            self.model_count(),
            INPUT_DIM,
            HIDDEN_DIM,
            HIDDEN_DIM,
            OUTPUT_DIM,
            if self.item2.is_some() { "ok" } else { "missing" },
            if self.slider.is_some() { "ok" } else { "missing" },
            if self.copy_icon.is_some() { "ok" } else { "missing" },
            self.warnings.len()
        )
    }

    pub fn summary_json(&self) -> String {
        let mut models = vec![
            model_meta_json("hier_v4.coarse", &self.hier_v4.coarse),
            model_meta_json("hier_v4.fine_input", &self.hier_v4.fine_input),
            model_meta_json("hier_v4.fine_button", &self.hier_v4.fine_button),
            model_meta_json("flat.universal", &self.flat.universal),
            model_meta_json("flat.wechat", &self.flat.wechat),
        ];
        if let Some(ref set) = self.item2 {
            models.push(model_meta_json("item2.ext_widgets", &set.ext_widgets));
            models.push(model_meta_json("item2.widget_state", &set.widget_state));
        }
        if let Some(ref set) = self.slider {
            models.push(model_meta_json("slider.v1", &set.model));
        }
        if let Some(ref set) = self.copy_icon {
            models.push(model_meta_json("copy_icon.v1", &set.model));
        }
        let warnings_json = self
            .warnings
            .iter()
            .map(|w| escape_json_str(w))
            .collect::<Vec<_>>()
            .join(",");
        format!(
            "{{\"weightsRoot\":{},\"modelCount\":{},\"dims\":[{},{},{}],\"calibrated\":false,\"candidateAdoption\":\"not_applied\",\"models\":[{}],\"warnings\":[{}]}}",
            escape_json_str(&self.weights_root.display().to_string()),
            self.model_count(),
            INPUT_DIM,
            HIDDEN_DIM,
            OUTPUT_DIM,
            models.join(","),
            warnings_json
        )
    }
}

fn model_meta_json(slot: &str, model: &Model) -> String {
    format!(
        "{{\"slot\":{},\"modelId\":{},\"version\":{},\"digest\":{},\"adoption\":{}}}",
        escape_json_str(slot),
        escape_json_str(&model.model_id),
        escape_json_str(&model.version),
        escape_json_str(&model.digest),
        escape_json_str(&model.adoption),
    )
}

// =====================================================================
// Unit Tests
// =====================================================================

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;
    use std::sync::atomic::AtomicUsize;
    use std::sync::Arc;
    use std::thread;

    fn make_rgb_image(w: u32, h: u32, val: u8) -> OwnedRgbImage {
        OwnedRgbImage {
            data: vec![val; (w * h * 3) as usize],
            width: w,
            height: h,
        }
    }

    #[test]
    fn base64_rfc4648_vectors() {
        assert_eq!(base64_encode(b""), "");
        assert_eq!(base64_encode(b"f"), "Zg==");
        assert_eq!(base64_encode(b"fo"), "Zm8=");
        assert_eq!(base64_encode(b"foo"), "Zm9v");
        assert_eq!(base64_encode(b"foob"), "Zm9vYg==");
        assert_eq!(base64_encode(b"fooba"), "Zm9vYmE=");
        assert_eq!(base64_encode(b"foobar"), "Zm9vYmFy");
        assert_eq!(base64_encode(&[0xff, 0xee, 0xdd]), "/+7d");
    }

    #[test]
    fn parse_http_url_variants() {
        let p1 = parse_http_url("http://127.0.0.1:8787/v1/infer").unwrap();
        assert_eq!(p1.host, "127.0.0.1");
        assert_eq!(p1.port, 8787);
        assert_eq!(p1.path, "/v1/infer");

        let p2 = parse_http_url("http://localhost/infer").unwrap();
        assert_eq!(p2.port, 80);
        assert_eq!(p2.path, "/infer");

        let p3 = parse_http_url("http://[::1]:9000/test").unwrap();
        assert_eq!(p3.host, "::1");
        assert_eq!(p3.port, 9000);
        assert_eq!(p3.path, "/test");

        assert!(parse_http_url("https://127.0.0.1:8787/v1/infer").is_err());
    }

    #[test]
    fn parse_ocr_json_object_and_array() {
        let obj = r#"{
            "imageWidth": 1280,
            "imageHeight": 720,
            "count": 1,
            "items": [
                {"text": "确认", "confidence": 0.99, "x": 100, "y": 200, "width": 40, "height": 20, "cx": 120, "cy": 210}
            ]
        }"#;
        let tokens = parse_ocr_json(obj).unwrap();
        assert_eq!(tokens.len(), 1);
        assert_eq!(tokens[0].text, "确认");
        assert_eq!(tokens[0].bbox, BBox::new(100, 200, 40, 20));
        assert!((tokens[0].cx - 120.0).abs() < 1e-9);
        assert!((tokens[0].conf - 0.99).abs() < 1e-9);
        let borrowed = as_items(&tokens);
        assert_eq!(borrowed.len(), 1);
        assert_eq!(borrowed[0].text, "确认");

        let arr = r#"[{"text":"OK","conf":0.8,"x":10,"y":20,"w":30,"h":12}]"#;
        let tokens2 = parse_ocr_json(arr).unwrap();
        assert_eq!(tokens2.len(), 1);
        assert!((tokens2[0].cx - 25.0).abs() < 1e-9);
        assert!((tokens2[0].cy - 26.0).abs() < 1e-9);
    }

    #[test]
    fn vit_http_post_chunked_and_cache_hit() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let hits = Arc::new(AtomicUsize::new(0));
        let hits_srv = Arc::clone(&hits);

        let handle = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            hits_srv.fetch_add(1, Ordering::SeqCst);
            let mut req_buf = Vec::new();
            let mut chunk = [0u8; 4096];
            let mut expected_len = None;
            let mut header_end = None;
            loop {
                let n = stream.read(&mut chunk).unwrap();
                if n == 0 {
                    break;
                }
                req_buf.extend_from_slice(&chunk[..n]);
                if header_end.is_none() {
                    if let Some(pos) = find_subslice(&req_buf, b"\r\n\r\n") {
                        header_end = Some(pos);
                        let hdr = std::str::from_utf8(&req_buf[..pos]).unwrap();
                        for line in hdr.split("\r\n") {
                            if let Some((k, v)) = line.split_once(':') {
                                if k.eq_ignore_ascii_case("content-length") {
                                    expected_len = v.trim().parse::<usize>().ok();
                                }
                            }
                        }
                    }
                }
                if let (Some(he), Some(el)) = (header_end, expected_len) {
                    if req_buf.len() >= he + 4 + el {
                        break;
                    }
                }
            }

            let req_str = std::str::from_utf8(&req_buf).unwrap();
            assert!(req_str.starts_with("POST /v1/infer HTTP/1.1\r\n"));
            let body_start = header_end.unwrap() + 4;
            let body_json = parse_json(&req_str[body_start..]).unwrap();
            assert_eq!(body_json.field_str("task"), Some("feature"));
            assert_eq!(body_json.field_str("service"), Some("dinov2-small"));
            assert!(body_json
                .field("input")
                .and_then(|v| v.field_str("image_base64"))
                .is_some());

            let nums = (0..VIT_DIM)
                .map(|i| format!("{:.6}", (i as f64) * 0.001))
                .collect::<Vec<_>>()
                .join(",");
            let json_resp = format!("{{\"embedding\":[{nums}]}}");
            let mid = json_resp.len() / 2;
            let p1 = &json_resp[..mid];
            let p2 = &json_resp[mid..];
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n{:x}\r\n{p1}\r\n{:x}\r\n{p2}\r\n0\r\n\r\n",
                p1.len(),
                p2.len()
            );
            stream.write_all(resp.as_bytes()).unwrap();
            stream.flush().unwrap();
        });

        let client = VitClient::new(format!("http://{addr}/v1/infer"));
        let img = make_rgb_image(48, 48, 128);
        let bbox = BBox::new(4, 4, 24, 20);

        let (k1, e1, hit1) = client
            .fetch_embedding_keyed(img.as_view(), bbox, DEFAULT_VIT_PAD, DEFAULT_VIT_BG)
            .unwrap();
        assert!(!hit1);
        assert!((e1[0] - 0.0).abs() < 1e-9);
        assert!((e1[383] - 0.383).abs() < 1e-9);
        assert_eq!(client.cache_len(), 1);
        assert!(client.fetch_from_cache_only(&k1).is_some());

        // Second call hits SHA-256 cache and MUST skip HTTP (listener only accepts once).
        let (k2, e2, hit2) = client
            .fetch_embedding_keyed(img.as_view(), bbox, DEFAULT_VIT_PAD, DEFAULT_VIT_BG)
            .unwrap();
        assert!(hit2);
        assert_eq!(k1, k2);
        assert_eq!(e1, e2);

        let batch = client.batch_embeddings(img.as_view(), &[bbox, bbox]).unwrap();
        assert_eq!(batch.len(), 2);
        assert_eq!(batch[0], e1);
        assert_eq!(batch[1], e1);

        handle.join().unwrap();
        assert_eq!(hits.load(Ordering::SeqCst), 1);
    }

    fn test_scratch_dir(label: &str) -> PathBuf {
        let base = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("dist")
            .join("browser-target");
        let dir = base.join(format!("gui-io-{label}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        dir
    }

    #[test]
    fn temp_screenshot_drop_cleans_up() {
        let dir = test_scratch_dir("drop");
        let path = {
            let shot = create_unique_temp_png(&dir).unwrap();
            let p = shot.path().to_path_buf();
            assert!(p.exists());
            p
        };
        assert!(!path.exists());
        let _ = fs::remove_dir(&dir);
    }

    #[test]
    fn vit_cache_json_roundtrip() {
        let dir = test_scratch_dir("cache-rt");
        let cache_file = dir.join("vit_cache.json");
        let c1 = VitClient::new("http://127.0.0.1:0/v1/infer");
        let mut emb = [0.0f64; VIT_DIM];
        for (i, slot) in emb.iter_mut().enumerate() {
            *slot = (i as f64 - 100.0) * 0.01;
        }
        c1.insert_cache("deadbeef".to_string(), emb);
        assert_eq!(c1.save_cache_json(&cache_file).unwrap(), 1);

        let c2 = VitClient::new("http://127.0.0.1:0/v1/infer");
        assert_eq!(c2.load_cache_json(&cache_file).unwrap(), 1);
        let got = c2.fetch_from_cache_only("deadbeef").unwrap();
        for i in 0..VIT_DIM {
            assert!((got[i] - emb[i]).abs() < 1e-7);
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn model_bundle_loads_real_weights() {
        let weights_root = PathBuf::from("/Volumes/extension/code/NNAnything/training/weights/computer-use");
        if !weights_root.is_dir() {
            return;
        }
        let mut paths = GuiPaths::from_env();
        paths.weights_root = weights_root;
        let bundle = ModelBundle::load_all(&paths).expect("ModelBundle::load_all should succeed");
        assert_eq!(bundle.model_count(), 9, "summary: {}", bundle.summary());
        assert!(bundle.item2.is_some());
        assert!(bundle.slider.is_some());
        assert!(bundle.copy_icon.is_some());
        assert!(bundle.warnings.is_empty(), "warnings: {:?}", bundle.warnings);
        let summary_json = bundle.summary_json();
        assert!(summary_json.contains("\"modelCount\":9"));
        assert!(summary_json.contains("\"candidateAdoption\":\"not_applied\""));
    }

    #[test]
    fn model_bundle_optional_missing_does_not_panic() {
        let weights_root = PathBuf::from("/Volumes/extension/code/NNAnything/training/weights/computer-use");
        if !weights_root.is_dir() {
            return;
        }
        // Point to a scratch weights root containing only required hier_v4 + flat files.
        let tmp_root = test_scratch_dir("opt-missing");
        let required = [
            HIER_POLICY_V4.coarse_model,
            HIER_POLICY_V4.fine_input_model,
            HIER_POLICY_V4.fine_button_model,
            HIER_POLICY_V4.pca_path,
            HIER_POLICY_V4.thresholds_path,
            FLAT_DEFAULT_MODEL,
            FLAT_WECHAT_MODEL,
            FLAT_DEFAULT_PCA,
            FLAT_DEFAULT_THRESHOLDS,
        ];
        for rel in required {
            let dst = tmp_root.join(rel);
            fs::create_dir_all(dst.parent().unwrap()).unwrap();
            fs::copy(weights_root.join(rel), dst).unwrap();
        }
        let mut paths = GuiPaths::from_env();
        paths.weights_root = tmp_root.clone();
        let bundle = ModelBundle::load_all(&paths).expect("required models should load");
        assert_eq!(bundle.model_count(), 5);
        assert!(bundle.item2.is_none());
        assert!(bundle.slider.is_none());
        assert!(bundle.copy_icon.is_none());
        assert_eq!(bundle.warnings.len(), 3);
        let _ = fs::remove_dir_all(&tmp_root);
    }
}
