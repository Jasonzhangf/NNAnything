//! Declarative 3-domain modular NNBIN v2 chip health & SQLite capacity monitor.
//!
//! Reads only the 40-byte NNBIN001 header + metadata JSON (zero tensor decoding) and
//! `stat()` metadata for SQLite main/WAL/SHM files so `/health` and `/v1/state` stay O(1) `<2ms`.

use crate::nnbin::{HEADER_BYTES, HEADER_BYTES_V2, MAGIC};
use serde_json::{json, Value};
use std::fs::{self, File};
use std::io::Read;
use std::path::Path;

const MIB: u64 = 1024 * 1024;
const GIB: u64 = 1024 * MIB;
const MAX_HEADER_META_READ: usize = 8192;

#[derive(Debug, Clone, Copy)]
struct ModularChipSpec {
    domain: &'static str,
    chip_id: &'static str,
    rel_nnbin: &'static str,
    rel_calib: Option<&'static str>,
}

// @table:chips object=ModularChipSpec module=nn_daemon_health
const MODULAR_CHIP_TABLE: &[ModularChipSpec] = &[
    // `code` domain: 6 NNBIN v2 FiLM micro-chips + calibration sidecars under ~/.nn-node/models/chips/
    ModularChipSpec { domain: "code", chip_id: "op-call-hop-rank", rel_nnbin: "models/chips/op-call-hop-rank.nnbin", rel_calib: Some("models/chips/op-call-hop-rank.calib.json") },
    ModularChipSpec { domain: "code", chip_id: "op-cg1-schema", rel_nnbin: "models/chips/op-cg1-schema.nnbin", rel_calib: Some("models/chips/op-cg1-schema.calib.json") },
    ModularChipSpec { domain: "code", chip_id: "op-diagnose-rank", rel_nnbin: "models/chips/op-diagnose-rank.nnbin", rel_calib: Some("models/chips/op-diagnose-rank.calib.json") },
    ModularChipSpec { domain: "code", chip_id: "op-route-select", rel_nnbin: "models/chips/op-route-select.nnbin", rel_calib: Some("models/chips/op-route-select.calib.json") },
    ModularChipSpec { domain: "code", chip_id: "op-symbol-disambig", rel_nnbin: "models/chips/op-symbol-disambig.nnbin", rel_calib: Some("models/chips/op-symbol-disambig.calib.json") },
    ModularChipSpec { domain: "code", chip_id: "op-value-flow", rel_nnbin: "models/chips/op-value-flow.nnbin", rel_calib: Some("models/chips/op-value-flow.calib.json") },
    // `browser` domain: 4 NNBIN v2 FiLM micro-chips + calibration sidecars under ~/.nn-node/chips/nn-browser/
    ModularChipSpec { domain: "browser", chip_id: "op-card-disambig", rel_nnbin: "chips/nn-browser/op-card-disambig.nnbin", rel_calib: Some("chips/nn-browser/op-card-disambig.calib.json") },
    ModularChipSpec { domain: "browser", chip_id: "op-slot-bind", rel_nnbin: "chips/nn-browser/op-slot-bind.nnbin", rel_calib: Some("chips/nn-browser/op-slot-bind.calib.json") },
    ModularChipSpec { domain: "browser", chip_id: "op-stack-and-phase", rel_nnbin: "chips/nn-browser/op-stack-and-phase.nnbin", rel_calib: Some("chips/nn-browser/op-stack-and-phase.calib.json") },
    ModularChipSpec { domain: "browser", chip_id: "op-trigger-actuate", rel_nnbin: "chips/nn-browser/op-trigger-actuate.nnbin", rel_calib: Some("chips/nn-browser/op-trigger-actuate.calib.json") },
];

#[derive(Debug, Clone, Copy)]
struct ChipSlotDirSpec {
    domain: &'static str,
    rel_dir: &'static str,
}

// @table:resources object=ChipSlotDirSpec module=nn_daemon_health
const CHIP_SLOT_DIRS: &[ChipSlotDirSpec] = &[
    ChipSlotDirSpec { domain: "code", rel_dir: "models/chips" },
    ChipSlotDirSpec { domain: "browser", rel_dir: "chips/nn-browser" },
    ChipSlotDirSpec { domain: "computer", rel_dir: "chips/nn-computer" },
];

#[derive(Debug, Clone, Copy)]
struct SqliteCapacitySpec {
    id: &'static str,
    domain: &'static str,
    rel_path: &'static str,
    warn_bytes: u64,
    crit_bytes: u64,
}

// @table:resources object=SqliteCapacitySpec module=nn_daemon_health
const SQLITE_CAPACITY_TABLE: &[SqliteCapacitySpec] = &[
    SqliteCapacitySpec { id: "nn_code_state", domain: "code", rel_path: "nn_code_state.sqlite3", warn_bytes: 2 * GIB, crit_bytes: 4 * GIB },
    SqliteCapacitySpec { id: "nn_browser_state", domain: "browser", rel_path: "nn_browser_state.sqlite3", warn_bytes: 256 * MIB, crit_bytes: GIB },
    SqliteCapacitySpec { id: "nn_computer_state", domain: "computer", rel_path: "nn_computer_state.sqlite3", warn_bytes: 256 * MIB, crit_bytes: GIB },
    SqliteCapacitySpec { id: "daemon_state", domain: "daemon", rel_path: "state.sqlite3", warn_bytes: 128 * MIB, crit_bytes: 512 * MIB },
];

#[derive(Debug, Clone, Copy)]
struct CalibKeyAliasRow {
    canonical: &'static str,
    keys: &'static [&'static str],
}

// @table:protocols object=CalibKeyAliasRow module=nn_daemon_health protocol=chip_calib_sidecar
const CALIB_KEY_ALIASES: &[CalibKeyAliasRow] = &[
    CalibKeyAliasRow { canonical: "temperature", keys: &["temperature"] },
    CalibKeyAliasRow { canonical: "eceAfter", keys: &["eceAfter", "ece_after"] },
    CalibKeyAliasRow { canonical: "digest", keys: &["candidateDigest", "digest"] },
    CalibKeyAliasRow { canonical: "operatorId", keys: &["operatorId", "operator_id"] },
];

#[derive(Debug, Clone, Copy)]
struct CalibSchemaAliasRow {
    schema: &'static str,
    domain: &'static str,
}

// @table:protocols object=CalibSchemaAliasRow module=nn_daemon_health protocol=chip_calib_schema
const CALIB_SCHEMA_ALIASES: &[CalibSchemaAliasRow] = &[
    CalibSchemaAliasRow { schema: "nnanything.nn-browser.chip-calibration.v1", domain: "browser" },
    CalibSchemaAliasRow { schema: "nnanything.browser-operator-cartridge.calib.v1", domain: "browser" },
    CalibSchemaAliasRow { schema: "nnanything.nn-code.chip-calib.v1", domain: "code" },
];

const WATERMARK_TABLE: &[(&str, bool, bool)] = &[
    // (label, >= crit, >= warn)
    ("critical", true, true),
    ("warn", false, true),
    ("ok", false, false),
];

fn watermark_for_size(total_bytes: u64, warn_bytes: u64, crit_bytes: u64) -> &'static str {
    let hit_crit = total_bytes >= crit_bytes;
    let hit_warn = total_bytes >= warn_bytes;
    WATERMARK_TABLE
        .iter()
        .find(|(_, c, w)| *c == hit_crit && *w == hit_warn)
        .map(|(label, _, _)| *label)
        .unwrap_or("ok")
}

fn read_u32_le(buf: &[u8], off: usize) -> u32 {
    u32::from_le_bytes([buf[off], buf[off + 1], buf[off + 2], buf[off + 3]])
}

// @chip:circuit-pure
fn inspect_nnbin_header(path: &Path) -> Value {
    let file_len = match fs::metadata(path) {
        Ok(m) => m.len(),
        Err(_) => return json!({ "status": "missing", "present": false }),
    };
    let mut file = match File::open(path) {
        Ok(f) => f,
        Err(e) => return json!({ "status": "unreadable", "present": true, "error": e.to_string() }),
    };
    let mut buf = vec![0u8; MAX_HEADER_META_READ.min(file_len as usize)];
    let n = match file.read(&mut buf) {
        Ok(read) => read,
        Err(e) => return json!({ "status": "unreadable", "present": true, "error": e.to_string() }),
    };
    buf.truncate(n);
    if buf.len() < HEADER_BYTES || &buf[..8] != MAGIC {
        return json!({
            "status": "invalid_magic",
            "present": true,
            "bytes": file_len,
        });
    }
    let format_version = read_u32_le(&buf, 8);
    let in_dim = read_u32_le(&buf, 12);
    let hidden_dim = read_u32_le(&buf, 16);
    let out_dim = read_u32_le(&buf, 20);
    let meta_len = read_u32_le(&buf, 24) as usize;
    let (hdr_bytes, cond_dim, head_kind, film_flags) = if format_version == 2 && buf.len() >= HEADER_BYTES_V2 {
        (HEADER_BYTES_V2, Some(read_u32_le(&buf, 28)), Some(read_u32_le(&buf, 32)), Some(read_u32_le(&buf, 36)))
    } else {
        (HEADER_BYTES, None, None, None)
    };
    let meta_val = if hdr_bytes + meta_len <= buf.len() {
        std::str::from_utf8(&buf[hdr_bytes..hdr_bytes + meta_len])
            .ok()
            .and_then(|s| serde_json::from_str::<Value>(s).ok())
            .unwrap_or(Value::Null)
    } else {
        Value::Null
    };
    json!({
        "status": "ok",
        "present": true,
        "bytes": file_len,
        "formatVersion": format_version,
        "inDim": in_dim,
        "hiddenDim": hidden_dim,
        "outDim": out_dim,
        "condDim": cond_dim,
        "headKind": head_kind,
        "filmFlags": film_flags,
        "modelId": meta_val.get("modelId").cloned().unwrap_or(Value::Null),
        "version": meta_val.get("version").cloned().unwrap_or(Value::Null),
        "metaStatus": meta_val.get("status").cloned().unwrap_or(Value::Null),
        "adoption": meta_val.get("adoption").cloned().unwrap_or(Value::Null),
    })
}

fn lookup_alias<'a>(obj: &'a Value, canonical: &str) -> Value {
    CALIB_KEY_ALIASES
        .iter()
        .find(|row| row.canonical == canonical)
        .and_then(|row| row.keys.iter().find_map(|k| obj.get(*k)))
        .cloned()
        .unwrap_or(Value::Null)
}

fn inspect_calib_sidecar(path: &Path) -> Value {
    let raw = match fs::read_to_string(path) {
        Ok(s) => s,
        Err(_) => return json!({ "present": false }),
    };
    let parsed: Value = match serde_json::from_str(&raw) {
        Ok(v) => v,
        Err(e) => return json!({ "present": true, "status": "invalid_json", "error": e.to_string() }),
    };
    let schema_str = parsed.get("schema").and_then(Value::as_str).unwrap_or("");
    let schema_row = CALIB_SCHEMA_ALIASES.iter().find(|r| r.schema == schema_str);
    let status = if schema_row.is_some() { "ok" } else { "unknown_schema" };
    json!({
        "present": true,
        "status": status,
        "schema": parsed.get("schema").cloned().unwrap_or(Value::Null),
        "schemaDomain": schema_row.map(|r| json!(r.domain)).unwrap_or(Value::Null),
        "operatorId": lookup_alias(&parsed, "operatorId"),
        "temperature": lookup_alias(&parsed, "temperature"),
        "eceAfter": lookup_alias(&parsed, "eceAfter"),
        "digest": lookup_alias(&parsed, "digest"),
    })
}

fn discover_computer_chips(slot_dir: &Path) -> Vec<Value> {
    let Ok(entries) = fs::read_dir(slot_dir) else {
        return Vec::new();
    };
    let mut names: Vec<String> = entries
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().to_string();
            name.ends_with(".nnbin").then_some(name)
        })
        .collect();
    names.sort();
    names
        .into_iter()
        .map(|file_name| {
            let chip_id = file_name.trim_end_matches(".nnbin").to_string();
            let nnbin_path = slot_dir.join(&file_name);
            let calib_path = slot_dir.join(format!("{chip_id}.calib.json"));
            let mut info = inspect_nnbin_header(&nnbin_path);
            if let Some(obj) = info.as_object_mut() {
                obj.insert("chipId".into(), json!(chip_id));
                obj.insert("path".into(), json!(nnbin_path.display().to_string()));
                obj.insert("calibration".into(), inspect_calib_sidecar(&calib_path));
            }
            info
        })
        .collect()
}

pub fn inspect_modular_chips(data_dir: &Path) -> Value {
    let mut domains = serde_json::Map::new();
    let mut total_expected = 0usize;
    let mut total_ok = 0usize;
    let mut total_calibrated = 0usize;

    for slot in CHIP_SLOT_DIRS {
        let slot_path = data_dir.join(slot.rel_dir);
        let dir_exists = slot_path.is_dir();
        let chips: Vec<Value> = if slot.domain == "computer" {
            discover_computer_chips(&slot_path)
        } else {
            MODULAR_CHIP_TABLE
                .iter()
                .filter(|spec| spec.domain == slot.domain)
                .map(|spec| {
                    let nnbin_path = data_dir.join(spec.rel_nnbin);
                    let mut info = inspect_nnbin_header(&nnbin_path);
                    let calib = spec
                        .rel_calib
                        .map(|rel| inspect_calib_sidecar(&data_dir.join(rel)))
                        .unwrap_or_else(|| json!({ "present": false }));
                    if let Some(obj) = info.as_object_mut() {
                        obj.insert("chipId".into(), json!(spec.chip_id));
                        obj.insert("path".into(), json!(nnbin_path.display().to_string()));
                        obj.insert("calibration".into(), calib);
                    }
                    info
                })
                .collect()
        };
        let ok_count = chips
            .iter()
            .filter(|c| c.get("status").and_then(Value::as_str) == Some("ok"))
            .count();
        let calib_count = chips
            .iter()
            .filter(|c| {
                c.get("calibration")
                    .and_then(|cb| cb.get("status"))
                    .and_then(Value::as_str)
                    == Some("ok")
            })
            .count();
        total_expected += if slot.domain == "computer" { 0 } else { chips.len() };
        total_ok += ok_count;
        total_calibrated += calib_count;

        let slot_status = match (slot.domain, dir_exists, ok_count, chips.len()) {
            ("computer", false, _, _) => "slot_uninitialized",
            ("computer", true, 0, _) => "slot_empty",
            (_, _, ok, len) if ok == len && len > 0 => "healthy",
            (_, _, ok, _) if ok > 0 => "degraded",
            _ => "missing",
        };

        domains.insert(
            slot.domain.to_string(),
            json!({
                "dir": slot_path.display().to_string(),
                "dirExists": dir_exists,
                "status": slot_status,
                "presentCount": ok_count,
                "expectedCount": if slot.domain == "computer" { Value::Null } else { json!(chips.len()) },
                "calibratedCount": calib_count,
                "chips": chips,
            }),
        );
    }

    json!({
        "expectedTotal": total_expected,
        "healthyTotal": total_ok,
        "calibratedTotal": total_calibrated,
        "domains": Value::Object(domains),
    })
}

fn file_bytes_or_zero(path: &Path) -> (bool, u64) {
    match fs::metadata(path) {
        Ok(m) => (true, m.len()),
        Err(_) => (false, 0),
    }
}

pub fn inspect_sqlite_capacity(data_dir: &Path) -> Value {
    let mut entries = serde_json::Map::new();
    let mut max_watermark = "ok";
    let mut alerts = Vec::new();
    let mut grand_total_bytes: u64 = 0;

    for spec in SQLITE_CAPACITY_TABLE {
        let main_path = data_dir.join(spec.rel_path);
        let wal_path = data_dir.join(format!("{}-wal", spec.rel_path));
        let shm_path = data_dir.join(format!("{}-shm", spec.rel_path));
        let (present, main_bytes) = file_bytes_or_zero(&main_path);
        let (_, wal_bytes) = file_bytes_or_zero(&wal_path);
        let (_, shm_bytes) = file_bytes_or_zero(&shm_path);
        let total_bytes = main_bytes + wal_bytes + shm_bytes;
        grand_total_bytes += total_bytes;

        let watermark = if !present {
            "missing"
        } else {
            watermark_for_size(total_bytes, spec.warn_bytes, spec.crit_bytes)
        };
        if watermark == "critical" {
            max_watermark = "critical";
            alerts.push(json!({
                "db": spec.id,
                "domain": spec.domain,
                "watermark": "critical",
                "totalBytes": total_bytes,
                "thresholdBytes": spec.crit_bytes,
            }));
        } else if watermark == "warn" {
            if max_watermark == "ok" {
                max_watermark = "warn";
            }
            alerts.push(json!({
                "db": spec.id,
                "domain": spec.domain,
                "watermark": "warn",
                "totalBytes": total_bytes,
                "thresholdBytes": spec.warn_bytes,
            }));
        }

        let total_mib = ((total_bytes as f64 / MIB as f64) * 100.0).round() / 100.0;
        entries.insert(
            spec.id.to_string(),
            json!({
                "domain": spec.domain,
                "path": main_path.display().to_string(),
                "present": present,
                "mainBytes": main_bytes,
                "walBytes": wal_bytes,
                "shmBytes": shm_bytes,
                "totalBytes": total_bytes,
                "totalMiB": total_mib,
                "warnBytes": spec.warn_bytes,
                "critBytes": spec.crit_bytes,
                "watermark": watermark,
            }),
        );
    }

    let grand_mib = ((grand_total_bytes as f64 / MIB as f64) * 100.0).round() / 100.0;
    json!({
        "status": max_watermark,
        "totalBytes": grand_total_bytes,
        "totalMiB": grand_mib,
        "alertCount": alerts.len(),
        "alerts": alerts,
        "databases": Value::Object(entries),
    })
}

pub fn inspect_node_health(data_dir: &Path) -> Value {
    json!({
        "modularChips": inspect_modular_chips(data_dir),
        "sqliteCapacity": inspect_sqlite_capacity(data_dir),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn tmp_dir(label: &str) -> std::path::PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!("nn_node_health_{label}_{nanos}"));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn write_fake_v2_nnbin(path: &Path, model_id: &str) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let meta = format!(
            "{{\"modelId\":\"{model_id}\",\"version\":\"1.0\",\"status\":\"uncalibrated\",\"adoption\":\"not_applied\"}}"
        );
        let mut buf = Vec::new();
        buf.extend_from_slice(MAGIC);
        buf.extend_from_slice(&2u32.to_le_bytes());
        buf.extend_from_slice(&64u32.to_le_bytes());
        buf.extend_from_slice(&64u32.to_le_bytes());
        buf.extend_from_slice(&1u32.to_le_bytes());
        buf.extend_from_slice(&(meta.len() as u32).to_le_bytes());
        buf.extend_from_slice(&16u32.to_le_bytes());
        buf.extend_from_slice(&0u32.to_le_bytes());
        buf.extend_from_slice(&3u32.to_le_bytes());
        buf.extend_from_slice(meta.as_bytes());
        fs::write(path, buf).unwrap();
    }

    #[test]
    fn inspects_3_domain_chips_and_both_calib_schemas() {
        let dir = tmp_dir("chips");
        for spec in MODULAR_CHIP_TABLE {
            write_fake_v2_nnbin(&dir.join(spec.rel_nnbin), spec.chip_id);
        }
        // Schema v1 sidecar
        fs::write(
            dir.join("chips/nn-browser/op-card-disambig.calib.json"),
            r#"{"schema":"nnanything.nn-browser.chip-calibration.v1","operatorId":"op-card-disambig","candidateDigest":"aaa","temperature":0.02,"eceAfter":0.0}"#,
        )
        .unwrap();
        // Cartridge sidecar schema (browser)
        fs::write(
            dir.join("chips/nn-browser/op-stack-and-phase.calib.json"),
            r#"{"schema":"nnanything.browser-operator-cartridge.calib.v1","operator_id":"op-stack-and-phase","digest":"bbb","temperature":0.01,"ece_after":0.0}"#,
        )
        .unwrap();
        // Code chip-calib sidecar schema
        fs::write(
            dir.join("models/chips/op-symbol-disambig.calib.json"),
            r#"{"schema":"nnanything.nn-code.chip-calib.v1","operatorId":"op-symbol-disambig","candidateDigest":"ccc","temperature":0.05,"eceAfter":0.1074}"#,
        )
        .unwrap();

        let report = inspect_modular_chips(&dir);
        assert_eq!(report["expectedTotal"], 10);
        assert_eq!(report["healthyTotal"], 10);
        assert_eq!(report["calibratedTotal"], 3);
        assert_eq!(report["domains"]["code"]["calibratedCount"], 1);
        assert_eq!(report["domains"]["code"]["status"], "healthy");
        assert_eq!(report["domains"]["browser"]["status"], "healthy");
        assert_eq!(report["domains"]["computer"]["status"], "slot_uninitialized");
        let code_chips = report["domains"]["code"]["chips"].as_array().unwrap();
        let sym = code_chips
            .iter()
            .find(|c| c["chipId"] == "op-symbol-disambig")
            .unwrap();
        assert_eq!(sym["calibration"]["digest"], "ccc");
        assert_eq!(sym["calibration"]["eceAfter"], 0.1074);
        assert!(CALIB_SCHEMA_ALIASES.iter().any(|r| r.schema == "nnanything.nn-code.chip-calib.v1"));
        let browser_chips = report["domains"]["browser"]["chips"].as_array().unwrap();
        let stack = browser_chips
            .iter()
            .find(|c| c["chipId"] == "op-stack-and-phase")
            .unwrap();
        assert_eq!(stack["calibration"]["digest"], "bbb");
        assert_eq!(stack["calibration"]["eceAfter"], 0.0);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn detects_sqlite_watermarks_and_missing_computer_db() {
        let dir = tmp_dir("sqlite");
        fs::write(dir.join("state.sqlite3"), vec![0u8; 4096]).unwrap();
        fs::write(dir.join("nn_browser_state.sqlite3"), vec![0u8; 1024]).unwrap();
        let report = inspect_sqlite_capacity(&dir);
        assert_eq!(report["status"], "ok");
        assert_eq!(report["databases"]["daemon_state"]["watermark"], "ok");
        assert_eq!(report["databases"]["nn_browser_state"]["watermark"], "ok");
        assert_eq!(report["databases"]["nn_computer_state"]["watermark"], "missing");
        assert_eq!(report["databases"]["nn_code_state"]["watermark"], "missing");
        assert_eq!(watermark_for_size(2 * GIB, 2 * GIB, 4 * GIB), "warn");
        assert_eq!(watermark_for_size(4 * GIB, 2 * GIB, 4 * GIB), "critical");
        let _ = fs::remove_dir_all(&dir);
    }
}
