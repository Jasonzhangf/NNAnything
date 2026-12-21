//! Read-only host catalog bridge for sealed `appsdk-chip-wasm/v1` L0 artifacts.

use crate::json::parse_json;
use std::fs;
use std::path::{Path, PathBuf};

pub const SCORE_GATE_CHIP_ID: &str = "score-gate-chip";
pub const SCORE_GATE_CHIP_VERSION: &str = "0.1.0";
pub const BOX_NMS_CHIP_ID: &str = "box-nms-chip";
pub const BOX_NMS_CHIP_VERSION: &str = "0.1.0";

const WASM_MAGIC: [u8; 8] = [0x00, b'a', b's', b'm', 0x01, 0x00, 0x00, 0x00];

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SealedArtifact {
    pub chip_id: String,
    pub version: String,
    pub archetype: String,
    pub wasm_path: PathBuf,
    pub wasm_bytes_len: usize,
    pub abi_version: u32,
}

/// Validates and resolves an immutable sealed `.wasm` chip from `sealed_root`.
pub fn load_from_sealed_catalog(
    chip_id: &str,
    version: &str,
    sealed_root: &Path,
) -> Result<SealedArtifact, String> {
    if chip_id.is_empty()
        || version.is_empty()
        || chip_id.contains('/')
        || version.contains('/')
        || chip_id.contains("..")
        || version.contains("..")
    {
        return Err("INVALID_SEALED_CHIP_REF".to_string());
    }
    let dir = sealed_root.join(chip_id).join(version);
    let manifest_path = dir.join("manifest.json");
    let raw = fs::read_to_string(&manifest_path)
        .map_err(|e| format!("SEALED_MANIFEST_MISSING ({}): {e}", manifest_path.display()))?;
    let val = parse_json(&raw).map_err(|_| "SEALED_MANIFEST_INVALID".to_string())?;

    let m_id = val.field_str("chip_id").ok_or("SEALED_MANIFEST_MISSING_CHIP_ID")?;
    let m_ver = val.field_str("version").ok_or("SEALED_MANIFEST_MISSING_VERSION")?;
    let archetype = val.field_str("archetype").unwrap_or("").to_string();
    let status = val.field_str("conformance_status").ok_or("SEALED_MANIFEST_MISSING_STATUS")?;
    let pure = val.field_bool("pure_no_imports").unwrap_or(false);
    let abi_version = val.field_f64("abi_version").unwrap_or(0.0) as u32;
    let wasm_file = val.field_str("wasm_file").ok_or("SEALED_MANIFEST_MISSING_WASM_FILE")?;

    if m_id != chip_id || m_ver != version {
        return Err("SEALED_MANIFEST_ID_MISMATCH".to_string());
    }
    if status != "PASS" {
        return Err(format!("SEALED_CONFORMANCE_NOT_PASSED: {status}"));
    }
    if !pure {
        return Err("SEALED_CHIP_NOT_PURE".to_string());
    }
    if abi_version != 1 {
        return Err(format!("SEALED_UNSUPPORTED_ABI: {abi_version}"));
    }

    let wasm_path = dir.join(wasm_file);
    let bytes = fs::read(&wasm_path)
        .map_err(|e| format!("SEALED_WASM_MISSING ({}): {e}", wasm_path.display()))?;
    if bytes.len() < 8 || bytes[..8] != WASM_MAGIC {
        return Err("SEALED_WASM_BAD_MAGIC".to_string());
    }
    if let Some(expected_len) = val.field_f64("wasm_bytes") {
        if expected_len as usize != bytes.len() {
            return Err("SEALED_WASM_SIZE_MISMATCH".to_string());
        }
    }

    Ok(SealedArtifact {
        chip_id: m_id.to_string(),
        version: m_ver.to_string(),
        archetype,
        wasm_path,
        wasm_bytes_len: bytes.len(),
        abi_version,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sealed_root() -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("chips")
            .join("sealed")
    }

    #[test]
    fn loads_both_sealed_l0_artifacts_and_verifies_contract() {
        let root = sealed_root();
        let score = load_from_sealed_catalog(SCORE_GATE_CHIP_ID, SCORE_GATE_CHIP_VERSION, &root)
            .expect("score-gate-chip sealed artifact");
        assert_eq!(score.chip_id, "score-gate-chip");
        assert_eq!(score.version, "0.1.0");
        assert_eq!(score.abi_version, 1);
        assert!(score.wasm_bytes_len > 8);

        let nms = load_from_sealed_catalog(BOX_NMS_CHIP_ID, BOX_NMS_CHIP_VERSION, &root)
            .expect("box-nms-chip sealed artifact");
        assert_eq!(nms.chip_id, "box-nms-chip");
        assert_eq!(nms.version, "0.1.0");
        assert_eq!(nms.abi_version, 1);
        assert!(nms.wasm_bytes_len > 8);
    }

    #[test]
    fn rejects_path_traversal_and_missing_sealed_ref() {
        let root = sealed_root();
        assert_eq!(
            load_from_sealed_catalog("../evil", "0.1.0", &root).unwrap_err(),
            "INVALID_SEALED_CHIP_REF"
        );
        assert!(
            load_from_sealed_catalog("missing-chip", "9.9.9", &root)
                .unwrap_err()
                .starts_with("SEALED_MANIFEST_MISSING")
        );
    }
}
