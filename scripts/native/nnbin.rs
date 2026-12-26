// NNBIN001 (64 -> 64 -> 64 -> 1 shared trunk plus optional FiLM goal modulation)
// v1: 28B header, 8,385 trunk f64s (read-only legacy, FiLM implicitly identity).
// v2: 40B header (cond_dim, head_kind, film_flags) + 40B metadata + trunk + optional FiLM generator weights.

use crate::json::escape_json_str;
use crate::sha256::sha256_hex;
use std::fs;
use std::io::Write;
use std::path::Path;

pub const MAGIC: &[u8; 8] = b"NNBIN001";
pub const FORMAT_VERSION: u32 = 1;
pub const FORMAT_VERSION_V2: u32 = 2;
pub const HEADER_BYTES: usize = 28;
pub const HEADER_BYTES_V2: usize = 40;
pub const INPUT_DIM: usize = 64;
pub const HIDDEN_DIM: usize = 64;
pub const OUTPUT_DIM: usize = 1;
pub const TOTAL_FLOATS: usize = 64 * 64 + 64 + 64 * 64 + 64 + 64 + 1; // 8,385
pub const COND_DIM: usize = 16;
pub const FILM_FLAG_L1: u32 = 1;
pub const FILM_FLAG_L2: u32 = 2;
pub const HEAD_KIND_POLICY: u32 = 0;
pub const HEAD_KIND_MAX: u32 = 4; // 0=policy,1=R,2=D,3=E,4=A
pub const FILM_LAYER_FLOATS_C16: usize = 2 * COND_DIM * HIDDEN_DIM + 2 * HIDDEN_DIM; // 2,176
pub const TOTAL_FLOATS_V2: usize = TOTAL_FLOATS + 2 * FILM_LAYER_FLOATS_C16; // 12,737
pub const SINGLE_TABLE_ENCODER_VERSION: &str = "nnanything.nn-code.single-table.encoder.v1";

/// R5 parent lineage evidence carried in NNBIN v2 metadata (`parentDigest`).
/// `Missing` = key absent in the artifact (legacy v2, no lineage evidence, never equals `Null`).
/// `Null` = explicit bootstrap root marker. `Digest` = sha256 of the parent artifact bytes.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ParentDigest {
    Digest(String),
    Null,
    Missing,
}

impl Default for ParentDigest {
    fn default() -> Self {
        ParentDigest::Missing
    }
}

impl ParentDigest {
    pub fn digest(&self) -> Option<&str> {
        match self {
            ParentDigest::Digest(hex) => Some(hex.as_str()),
            _ => None,
        }
    }
}

/// Lineage fact for the Gate 5 consumer: only a present digest is available evidence.
pub fn parent_digest_fact(model: &Model) -> ParentDigest {
    model.parent_digest.clone()
}

pub fn lineage_receipt_available(model: &Model) -> bool {
    model.parent_digest.digest().is_some()
}

#[derive(Clone, Debug)]
pub struct Model {
    pub model_id: String,
    pub version: String,
    pub encoder_version: String,
    pub adoption: String,
    pub format_version: u32,
    pub cond_dim: usize,
    pub head_kind: u32,
    pub film_flags: u32,
    pub w1: Vec<f64>,   // 4096
    pub b1: Vec<f64>,   // 64
    pub w2: Vec<f64>,   // 4096
    pub b2: Vec<f64>,   // 64
    pub wout: Vec<f64>, // 64
    pub bout: f64,
    pub wg1: Vec<f64>,  // 64 x cond_dim
    pub bg1: Vec<f64>,  // 64
    pub wb1: Vec<f64>,  // 64 x cond_dim
    pub bb1: Vec<f64>,  // 64
    pub wg2: Vec<f64>,  // 64 x cond_dim
    pub bg2: Vec<f64>,  // 64
    pub wb2: Vec<f64>,  // 64 x cond_dim
    pub bb2: Vec<f64>,  // 64
    pub parent_digest: ParentDigest,
    pub digest: String,
}

#[derive(Clone, Debug)]
pub struct TrainCandidate {
    pub candidate_ref: String,
    pub features: [f64; 64],
    pub allowed: bool,
}

#[derive(Clone, Debug)]
pub struct TrainGroup {
    pub group_ref: String,
    pub candidates: Vec<TrainCandidate>,
    pub weight: f64,
}

#[derive(Clone, Debug)]
pub struct EvalStats {
    pub loss: f64,
    pub accuracy: f64,
    pub correct_groups: usize,
    pub total_groups: usize,
}

#[derive(Clone, Debug)]
pub struct TrainOutcome {
    pub model: Model,
    pub initial_loss: f64,
    pub final_loss: f64,
    pub initial_accuracy: f64,
    pub final_accuracy: f64,
    pub epochs_run: usize,
}

fn read_u32_le(buf: &[u8], off: usize) -> u32 {
    u32::from_le_bytes([buf[off], buf[off + 1], buf[off + 2], buf[off + 3]])
}

fn read_f64_slice(buf: &[u8], off: &mut usize, count: usize) -> Vec<f64> {
    let mut out = Vec::with_capacity(count);
    for _ in 0..count {
        let v = f64::from_le_bytes([
            buf[*off], buf[*off + 1], buf[*off + 2], buf[*off + 3],
            buf[*off + 4], buf[*off + 5], buf[*off + 6], buf[*off + 7],
        ]);
        out.push(v);
        *off += 8;
    }
    out
}

fn nnbin_metadata_json(model: &Model, include_parent: bool) -> String {
    let base = format!(
        "{{\"modelId\":{},\"version\":{},\"encoderVersion\":{},\"status\":\"uncalibrated\",\"adoption\":{}",
        escape_json_str(&model.model_id),
        escape_json_str(&model.version),
        escape_json_str(&model.encoder_version),
        escape_json_str(&model.adoption),
    );
    let parent = match (&model.parent_digest, include_parent) {
        (ParentDigest::Digest(hex), true) => format!(",\"parentDigest\":{}", escape_json_str(hex)),
        (ParentDigest::Null, true) => ",\"parentDigest\":null".to_string(),
        _ => String::new(),
    };
    format!("{base}{parent}}}")
}

fn push_finite(out: &mut Vec<u8>, vals: &[f64]) -> Result<(), String> {
    for &v in vals {
        if !v.is_finite() {
            return Err("non-finite weight encountered while serializing NNBIN".to_string());
        }
        out.extend_from_slice(&v.to_le_bytes());
    }
    Ok(())
}

/// Number of f64 payloads for a v2 model with the given condition width and FiLM flags.
pub fn v2_payload_floats(cond_dim: usize, film_flags: u32) -> usize {
    let per_layer = 2 * cond_dim * HIDDEN_DIM + 2 * HIDDEN_DIM;
    let mut n = TOTAL_FLOATS;
    if film_flags & FILM_FLAG_L1 != 0 {
        n += per_layer;
    }
    if film_flags & FILM_FLAG_L2 != 0 {
        n += per_layer;
    }
    n
}

fn serialize_v1(model: &Model) -> Result<Vec<u8>, String> {
    let meta_bytes = nnbin_metadata_json(model, false);
    let meta_bytes = meta_bytes.as_bytes();
    let total = HEADER_BYTES + meta_bytes.len() + TOTAL_FLOATS * 8;
    let mut out = Vec::with_capacity(total);
    out.extend_from_slice(MAGIC);
    out.extend_from_slice(&FORMAT_VERSION.to_le_bytes());
    out.extend_from_slice(&(INPUT_DIM as u32).to_le_bytes());
    out.extend_from_slice(&(HIDDEN_DIM as u32).to_le_bytes());
    out.extend_from_slice(&(OUTPUT_DIM as u32).to_le_bytes());
    out.extend_from_slice(&(meta_bytes.len() as u32).to_le_bytes());
    out.extend_from_slice(meta_bytes);
    for slice in [&model.w1[..], &model.b1[..], &model.w2[..], &model.b2[..], &model.wout[..]] {
        push_finite(&mut out, slice)?;
    }
    push_finite(&mut out, std::slice::from_ref(&model.bout))?;
    Ok(out)
}

fn serialize_v2(model: &Model) -> Result<Vec<u8>, String> {
    if model.cond_dim == 0 {
        return Err("v2 cond_dim must be positive".to_string());
    }
    if model.film_flags & !(FILM_FLAG_L1 | FILM_FLAG_L2) != 0 {
        return Err(format!("unsupported v2 film_flags: {}", model.film_flags));
    }
    if model.head_kind > HEAD_KIND_MAX {
        return Err(format!("unsupported v2 head_kind: {}", model.head_kind));
    }
    let rows = model.cond_dim * HIDDEN_DIM;
    if [&model.wg1, &model.wb1, &model.wg2, &model.wb2].iter().any(|v| v.len() != rows)
        || [&model.bg1, &model.bb1, &model.bg2, &model.bb2].iter().any(|v| v.len() != HIDDEN_DIM)
    {
        return Err("v2 FiLM parameter shape mismatch".to_string());
    }
    let meta_bytes = nnbin_metadata_json(model, true);
    let meta_bytes = meta_bytes.as_bytes();
    let floats = v2_payload_floats(model.cond_dim, model.film_flags);
    let total = HEADER_BYTES_V2 + meta_bytes.len() + floats * 8;
    let mut out = Vec::with_capacity(total);
    out.extend_from_slice(MAGIC);
    out.extend_from_slice(&FORMAT_VERSION_V2.to_le_bytes());
    out.extend_from_slice(&(INPUT_DIM as u32).to_le_bytes());
    out.extend_from_slice(&(HIDDEN_DIM as u32).to_le_bytes());
    out.extend_from_slice(&(OUTPUT_DIM as u32).to_le_bytes());
    out.extend_from_slice(&(meta_bytes.len() as u32).to_le_bytes());
    out.extend_from_slice(&(model.cond_dim as u32).to_le_bytes());
    out.extend_from_slice(&model.head_kind.to_le_bytes());
    out.extend_from_slice(&model.film_flags.to_le_bytes());
    out.extend_from_slice(meta_bytes);
    for slice in [&model.w1[..], &model.b1[..], &model.w2[..], &model.b2[..], &model.wout[..]] {
        push_finite(&mut out, slice)?;
    }
    push_finite(&mut out, std::slice::from_ref(&model.bout))?;
    if model.film_flags & FILM_FLAG_L1 != 0 {
        for slice in [&model.wg1[..], &model.bg1[..], &model.wb1[..], &model.bb1[..]] {
            push_finite(&mut out, slice)?;
        }
    }
    if model.film_flags & FILM_FLAG_L2 != 0 {
        for slice in [&model.wg2[..], &model.bg2[..], &model.wb2[..], &model.bb2[..]] {
            push_finite(&mut out, slice)?;
        }
    }
    Ok(out)
}

pub fn serialize_nnbin(model: &Model) -> Result<Vec<u8>, String> {
    match model.format_version {
        FORMAT_VERSION => serialize_v1(model),
        FORMAT_VERSION_V2 => serialize_v2(model),
        other => Err(format!("unsupported NNBIN version: {other}")),
    }
}

pub fn parse_nnbin_bytes(buf: &[u8]) -> Result<Model, String> {
    decode_nnbin(buf).map(|(model, _)| model)
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct Metadata {
    model_id: String,
    version: String,
    encoder_version: String,
    #[serde(alias = "candidateAdoption")]
    adoption: String,
    #[serde(default, deserialize_with = "deserialize_parent_digest")]
    parent_digest: ParentDigest,
}

fn deserialize_parent_digest<'de, D>(deserializer: D) -> Result<ParentDigest, D::Error>
where
    D: serde::Deserializer<'de>,
{
    use serde::Deserialize as _;
    let opt = Option::<String>::deserialize(deserializer).map_err(|e| {
        serde::de::Error::custom(format!("parentDigest must be a hex string or null: {e}"))
    })?;
    Ok(match opt {
        Some(hex) => ParentDigest::Digest(hex),
        None => ParentDigest::Null,
    })
}

fn decode_trunk(buf: &[u8], off: &mut usize) -> Result<(Vec<f64>, Vec<f64>, Vec<f64>, Vec<f64>, Vec<f64>, f64), String> {
    let w1 = read_f64_slice(buf, off, HIDDEN_DIM * INPUT_DIM);
    let b1 = read_f64_slice(buf, off, HIDDEN_DIM);
    let w2 = read_f64_slice(buf, off, HIDDEN_DIM * HIDDEN_DIM);
    let b2 = read_f64_slice(buf, off, HIDDEN_DIM);
    let wout = read_f64_slice(buf, off, HIDDEN_DIM);
    let bout = read_f64_slice(buf, off, 1)[0];
    if !bout.is_finite() || [&w1, &b1, &w2, &b2, &wout].iter().any(|v| v.iter().any(|x| !x.is_finite())) {
        return Err("non-finite NNBIN parameter".into());
    }
    Ok((w1, b1, w2, b2, wout, bout))
}

fn parse_metadata(meta_str: &str) -> Result<Metadata, String> {
    let meta: Metadata =
        serde_json::from_str(meta_str).map_err(|e| format!("invalid NNBIN metadata: {e}"))?;
    if [&meta.model_id, &meta.version, &meta.encoder_version, &meta.adoption]
        .iter()
        .any(|v| v.trim().is_empty())
    {
        return Err("empty NNBIN metadata field".into());
    }
    Ok(meta)
}

fn decode_v1(buf: &[u8]) -> Result<(Model, &str), String> {
    let in_dim = read_u32_le(buf, 12) as usize;
    let hid_dim = read_u32_le(buf, 16) as usize;
    let out_dim = read_u32_le(buf, 20) as usize;
    if in_dim != INPUT_DIM || hid_dim != HIDDEN_DIM || out_dim != OUTPUT_DIM {
        return Err(format!("unsupported model dimensions: {in_dim}->{hid_dim}->{out_dim}"));
    }
    let meta_len = read_u32_le(buf, 24) as usize;
    let expected = HEADER_BYTES + meta_len + TOTAL_FLOATS * 8;
    if buf.len() != expected {
        return Err(format!("nnbin size mismatch: expected {expected}, got {}", buf.len()));
    }
    let meta_str = std::str::from_utf8(&buf[HEADER_BYTES..HEADER_BYTES + meta_len])
        .map_err(|_| "invalid NNBIN metadata UTF-8")?;
    let Metadata { model_id, version, encoder_version, adoption, .. } = parse_metadata(meta_str)?;
    let mut off = HEADER_BYTES + meta_len;
    let (w1, b1, w2, b2, wout, bout) = decode_trunk(buf, &mut off)?;
    let digest = sha256_hex(buf);
    let g_rows = COND_DIM * HIDDEN_DIM;
    Ok((Model {
        model_id,
        version,
        encoder_version,
        adoption,
        format_version: FORMAT_VERSION,
        cond_dim: COND_DIM,
        head_kind: HEAD_KIND_POLICY,
        film_flags: 0,
        w1,
        b1,
        w2,
        b2,
        wout,
        bout,
        wg1: vec![0.0; g_rows],
        bg1: vec![0.0; HIDDEN_DIM],
        wb1: vec![0.0; g_rows],
        bb1: vec![0.0; HIDDEN_DIM],
        wg2: vec![0.0; g_rows],
        bg2: vec![0.0; HIDDEN_DIM],
        wb2: vec![0.0; g_rows],
        bb2: vec![0.0; HIDDEN_DIM],
        parent_digest: ParentDigest::Missing,
        digest,
    }, meta_str))
}

fn decode_v2(buf: &[u8]) -> Result<(Model, &str), String> {
    if buf.len() < HEADER_BYTES_V2 {
        return Err(format!("nnbin v2 header too short: {} < {HEADER_BYTES_V2}", buf.len()));
    }
    let in_dim = read_u32_le(buf, 12) as usize;
    let hid_dim = read_u32_le(buf, 16) as usize;
    let out_dim = read_u32_le(buf, 20) as usize;
    if in_dim != INPUT_DIM || hid_dim != HIDDEN_DIM || out_dim != OUTPUT_DIM {
        return Err(format!("unsupported model dimensions: {in_dim}->{hid_dim}->{out_dim}"));
    }
    let meta_len = read_u32_le(buf, 24) as usize;
    let cond_dim = read_u32_le(buf, 28) as usize;
    let head_kind = read_u32_le(buf, 32);
    let film_flags = read_u32_le(buf, 36);
    if cond_dim == 0 || cond_dim > 4096 {
        return Err(format!("unsupported v2 cond_dim: {cond_dim}"));
    }
    if head_kind > HEAD_KIND_MAX {
        return Err(format!("unsupported v2 head_kind: {head_kind}"));
    }
    if film_flags & !(FILM_FLAG_L1 | FILM_FLAG_L2) != 0 {
        return Err(format!("unsupported v2 film_flags: {film_flags}"));
    }
    let floats = v2_payload_floats(cond_dim, film_flags);
    let expected = HEADER_BYTES_V2 + meta_len + floats * 8;
    if buf.len() != expected {
        return Err(format!("nnbin size mismatch: expected {expected}, got {}", buf.len()));
    }
    let meta_str = std::str::from_utf8(&buf[HEADER_BYTES_V2..HEADER_BYTES_V2 + meta_len])
        .map_err(|_| "invalid NNBIN metadata UTF-8")?;
    let Metadata { model_id, version, encoder_version, adoption, parent_digest } = parse_metadata(meta_str)?;
    let mut off = HEADER_BYTES_V2 + meta_len;
    let (w1, b1, w2, b2, wout, bout) = decode_trunk(buf, &mut off)?;
    let g_rows = cond_dim * HIDDEN_DIM;
    let mut wg1 = vec![0.0; g_rows];
    let mut bg1 = vec![0.0; HIDDEN_DIM];
    let mut wb1 = vec![0.0; g_rows];
    let mut bb1 = vec![0.0; HIDDEN_DIM];
    let mut wg2 = vec![0.0; g_rows];
    let mut bg2 = vec![0.0; HIDDEN_DIM];
    let mut wb2 = vec![0.0; g_rows];
    let mut bb2 = vec![0.0; HIDDEN_DIM];
    let read_layer = |buf: &[u8], off: &mut usize, wg: &mut Vec<f64>, bg: &mut Vec<f64>, wb: &mut Vec<f64>, bb: &mut Vec<f64>| -> Result<(), String> {
        *wg = read_f64_slice(buf, off, g_rows);
        *bg = read_f64_slice(buf, off, HIDDEN_DIM);
        *wb = read_f64_slice(buf, off, g_rows);
        *bb = read_f64_slice(buf, off, HIDDEN_DIM);
        if [&*wg, &*bg, &*wb, &*bb].iter().any(|v| v.iter().any(|x| !x.is_finite())) {
            return Err("non-finite NNBIN parameter".into());
        }
        Ok(())
    };
    if film_flags & FILM_FLAG_L1 != 0 {
        read_layer(buf, &mut off, &mut wg1, &mut bg1, &mut wb1, &mut bb1)?;
    }
    if film_flags & FILM_FLAG_L2 != 0 {
        read_layer(buf, &mut off, &mut wg2, &mut bg2, &mut wb2, &mut bb2)?;
    }
    let digest = sha256_hex(buf);
    Ok((Model {
        model_id,
        version,
        encoder_version,
        adoption,
        format_version: FORMAT_VERSION_V2,
        cond_dim,
        head_kind,
        film_flags,
        w1,
        b1,
        w2,
        b2,
        wout,
        bout,
        wg1,
        bg1,
        wb1,
        bb1,
        wg2,
        bg2,
        wb2,
        bb2,
        parent_digest,
        digest,
    }, meta_str))
}

pub fn decode_nnbin(buf: &[u8]) -> Result<(Model, &str), String> {
    if buf.len() < HEADER_BYTES || &buf[0..8] != MAGIC {
        return Err("invalid NNBIN001 magic header".to_string());
    }
    match read_u32_le(buf, 8) {
        FORMAT_VERSION => decode_v1(buf),
        FORMAT_VERSION_V2 => decode_v2(buf),
        _ => Err("unsupported NNBIN version".to_string()),
    }
}

/// Migrate a v1 (or v2) model to NNBIN v2 with zeroed FiLM generators (identity at epoch 0).
pub fn migrate_v1_to_v2(model: &Model) -> Model {
    let g_rows = COND_DIM * HIDDEN_DIM;
    let mut m = model.clone();
    m.format_version = FORMAT_VERSION_V2;
    m.cond_dim = COND_DIM;
    m.head_kind = if model.head_kind <= HEAD_KIND_MAX { model.head_kind } else { HEAD_KIND_POLICY };
    m.film_flags = FILM_FLAG_L1 | FILM_FLAG_L2;
    m.wg1 = vec![0.0; g_rows];
    m.bg1 = vec![0.0; HIDDEN_DIM];
    m.wb1 = vec![0.0; g_rows];
    m.bb1 = vec![0.0; HIDDEN_DIM];
    m.wg2 = vec![0.0; g_rows];
    m.bg2 = vec![0.0; HIDDEN_DIM];
    m.wb2 = vec![0.0; g_rows];
    m.bb2 = vec![0.0; HIDDEN_DIM];
    m.digest = String::new();
    m
}

pub fn load_policy(path: &Path, model_id: &str, encoder: &str) -> Result<Model, String> {
    let buf = fs::read(path).map_err(|e| format!("failed to read {}: {e}", path.display()))?;
    let model = parse_nnbin_bytes(&buf)?;
    if model.model_id != model_id || model.encoder_version != encoder {
        return Err(format!("MODEL_IDENTITY_MISMATCH: expected {model_id} / {encoder}"));
    }
    Ok(model)
}

fn publish_bytes(path: &Path, extension: &str, bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("mkdir {}: {e}", parent.display()))?;
    }
    let tmp = path.with_extension(format!("{extension}.{}.tmp", std::process::id()));
    let mut file = fs::OpenOptions::new().write(true).create_new(true).open(&tmp)
        .map_err(|e| format!("create temporary {}: {e}", tmp.display()))?;
    let write = file.write_all(bytes);
    drop(file);
    if let Err(error) = write.and_then(|_| fs::rename(&tmp, path)) {
        let message = format!("publish {}: {error}", path.display());
        fs::remove_file(&tmp).map_err(|e| format!("{message}, cleanup {}: {e}", tmp.display()))?;
        return Err(message);
    }
    Ok(())
}

pub fn save_nnbin_atomic(path: &Path, model: &Model) -> Result<Model, String> {
    let bytes = serialize_nnbin(model)?;
    let decoded = parse_nnbin_bytes(&bytes)?;
    publish_bytes(path, "nnbin", &bytes)?;
    Ok(decoded)
}

pub fn save_unified_package_json_atomic(path: &Path, model: &Model) -> Result<(), String> {
    let fmt_vec = |v: &[f64]| -> String {
        v.iter().map(|x| format!("{x:.12}")).collect::<Vec<_>>().join(",")
    };
    let json = format!(
        "{{\n  \"schema\": \"nnanything.unified.model-package.v1\",\n  \"modelId\": {},\n  \"version\": {},\n  \"encoderVersion\": {},\n  \"status\": \"uncalibrated\",\n  \"adoption\": {},\n  \"architecture\": {{\n    \"inputSize\": 64,\n    \"hiddenLayers\": [64, 64],\n    \"outputSize\": 1,\n    \"activation\": \"relu\",\n    \"parameterCount\": 8385\n  }},\n  \"tensors\": {{\n    \"W1\": [{}],\n    \"b1\": [{}],\n    \"W2\": [{}],\n    \"b2\": [{}],\n    \"W3\": [{}],\n    \"b3\": {:.12}\n  }}\n}}\n",
        escape_json_str(&model.model_id),
        escape_json_str(&model.version),
        escape_json_str(&model.encoder_version),
        escape_json_str(&model.adoption),
        fmt_vec(&model.w1),
        fmt_vec(&model.b1),
        fmt_vec(&model.w2),
        fmt_vec(&model.b2),
        fmt_vec(&model.wout),
        model.bout,
    );
    publish_bytes(path, "json", json.as_bytes())
}

/// Deterministic Mulberry32 Xavier initialization for repeatable bootstrap training.
pub fn create_xavier_model(seed: u32, model_id: &str, version: &str) -> Model {
    let mut state = seed;
    let mut next_u = || -> f64 {
        state = state.wrapping_add(0x6d2b79f5);
        let mut t = (state ^ (state >> 15)).wrapping_mul(1 | state);
        t = (t.wrapping_add((t ^ (t >> 7)).wrapping_mul(61 | t))) ^ t;
        ((t ^ (t >> 14)) as f64) / 4294967296.0
    };
    let s1 = (6.0f64 / (INPUT_DIM + HIDDEN_DIM) as f64).sqrt();
    let s2 = (6.0f64 / (HIDDEN_DIM + HIDDEN_DIM) as f64).sqrt();
    let s3 = (6.0f64 / (HIDDEN_DIM + OUTPUT_DIM) as f64).sqrt();

    let mut w1 = vec![0.0f64; 4096];
    let b1 = vec![0.01f64; 64];
    let mut w2 = vec![0.0f64; 4096];
    let b2 = vec![0.01f64; 64];
    let mut wout = vec![0.0f64; 64];
    for v in &mut w1 { *v = (next_u() * 2.0 - 1.0) * s1; }
    for v in &mut w2 { *v = (next_u() * 2.0 - 1.0) * s2; }
    for v in &mut wout { *v = (next_u() * 2.0 - 1.0) * s3; }

    let m = Model {
        model_id: model_id.to_string(),
        version: version.to_string(),
        encoder_version: SINGLE_TABLE_ENCODER_VERSION.to_string(),
        adoption: "not_applied".to_string(),
        format_version: FORMAT_VERSION,
        cond_dim: COND_DIM,
        head_kind: HEAD_KIND_POLICY,
        film_flags: 0,
        w1,
        b1,
        w2,
        b2,
        wout,
        bout: 0.0,
        wg1: vec![0.0; COND_DIM * HIDDEN_DIM],
        bg1: vec![0.0; HIDDEN_DIM],
        wb1: vec![0.0; COND_DIM * HIDDEN_DIM],
        bb1: vec![0.0; HIDDEN_DIM],
        wg2: vec![0.0; COND_DIM * HIDDEN_DIM],
        bg2: vec![0.0; HIDDEN_DIM],
        wb2: vec![0.0; COND_DIM * HIDDEN_DIM],
        bb2: vec![0.0; HIDDEN_DIM],
        parent_digest: ParentDigest::Missing,
        digest: String::new(),
    };
    let bytes = serialize_nnbin(&m).unwrap_or_default();
    parse_nnbin_bytes(&bytes).unwrap_or(m)
}

pub fn forward_mlp64(model: &Model, x: &[f64; 64]) -> f64 {
    if model.film_flags == 0 {
        return forward_trace64(model, x).score;
    }
    let g = vec![0.0f64; model.cond_dim];
    crate::film::forward_raw(model, x, &g).unwrap_or(f64::NAN)
}

struct Trace64 {
    z1: [f64; 64],
    h1: [f64; 64],
    z2: [f64; 64],
    h2: [f64; 64],
    score: f64,
}

// Inference needs only the score. Inline so unused training activations can be eliminated.
#[inline]
fn forward_trace64(model: &Model, x: &[f64; 64]) -> Trace64 {
    let mut z1 = [0.0f64; 64];
    let mut h1 = [0.0f64; 64];
    for i in 0..64 {
        let mut s = model.b1[i];
        let base = i * 64;
        for j in 0..64 {
            s += model.w1[base + j] * x[j];
        }
        z1[i] = s;
        h1[i] = if s > 0.0 { s } else { 0.0 };
    }
    let mut z2 = [0.0f64; 64];
    let mut h2 = [0.0f64; 64];
    for i in 0..64 {
        let mut s = model.b2[i];
        let base = i * 64;
        for j in 0..64 {
            s += model.w2[base + j] * h1[j];
        }
        z2[i] = s;
        h2[i] = if s > 0.0 { s } else { 0.0 };
    }
    let mut score = model.bout;
    for i in 0..64 {
        score += model.wout[i] * h2[i];
    }
    Trace64 { z1, h1, z2, h2, score }
}

pub(crate) fn log_sum_exp(vals: &[f64]) -> f64 {
    let mut max_v = f64::NEG_INFINITY;
    for &v in vals {
        if v > max_v {
            max_v = v;
        }
    }
    let mut sum = 0.0f64;
    for &v in vals {
        sum += (v - max_v).exp();
    }
    max_v + sum.ln()
}

pub fn evaluate_groups(model: &Model, groups: &[TrainGroup]) -> EvalStats {
    // The denominator is the complete supplied partition.  Groups that cannot be
    // evaluated (including abstention-only groups) remain visible in the receipt;
    // they are not silently converted to a perfect empty score.
    let valid: Vec<&TrainGroup> = groups
        .iter()
        .filter(|g| {
            g.candidates.len() >= 2
                && g.candidates.iter().any(|c| c.allowed)
                && g.candidates.iter().any(|c| !c.allowed)
        })
        .collect();
    if valid.is_empty() {
        return EvalStats {
            loss: 0.0,
            accuracy: 0.0,
            correct_groups: 0,
            total_groups: groups.len(),
        };
    }
    let mut weighted_loss = 0.0f64;
    let mut total_w = 0.0f64;
    let mut correct = 0usize;
    for g in &valid {
        let scores: Vec<f64> = g.candidates.iter().map(|c| forward_mlp64(model, &c.features)).collect();
        let mut allowed_scores = Vec::new();
        let mut best_idx = 0usize;
        for (i, &s) in scores.iter().enumerate() {
            if s > scores[best_idx] {
                best_idx = i;
            }
            if g.candidates[i].allowed {
                allowed_scores.push(s);
            }
        }
        let l = log_sum_exp(&scores) - log_sum_exp(&allowed_scores);
        weighted_loss += l * g.weight;
        total_w += g.weight;
        if g.candidates[best_idx].allowed {
            correct += 1;
        }
    }
    EvalStats {
        loss: if total_w > 0.0 { weighted_loss / total_w } else { 0.0 },
        accuracy: (correct as f64) / (groups.len() as f64),
        correct_groups: correct,
        total_groups: groups.len(),
    }
}

pub fn train_group_loss_inherited(
    base: &Model,
    groups: &[TrainGroup],
    max_epochs: usize,
    target_loss: f64,
    lr: f64,
    anchor_l2: f64,
    next_version: &str,
) -> Result<TrainOutcome, String> {
    if base.film_flags != 0 {
        return Err("NNBIN v2 FiLM model requires crate::film trainer".to_string());
    }
    let valid: Vec<&TrainGroup> = groups
        .iter()
        .filter(|g| {
            g.candidates.len() >= 2
                && g.candidates.iter().any(|c| c.allowed)
                && g.candidates.iter().any(|c| !c.allowed)
        })
        .collect();

    let mut working = base.clone();
    working.version = next_version.to_string();
    working.adoption = "not_applied".to_string();

    let init_eval = evaluate_groups(&working, groups);
    if valid.is_empty() {
        let bytes = serialize_nnbin(&working)?;
        let model = parse_nnbin_bytes(&bytes)?;
        return Ok(TrainOutcome {
            model,
            initial_loss: init_eval.loss,
            final_loss: init_eval.loss,
            initial_accuracy: init_eval.accuracy,
            final_accuracy: init_eval.accuracy,
            epochs_run: 0,
        });
    }

    let beta1 = 0.9f64;
    let beta2 = 0.999f64;
    let eps = 1e-8f64;

    let mut m_w1 = vec![0.0f64; 4096];
    let mut v_w1 = vec![0.0f64; 4096];
    let mut m_b1 = vec![0.0f64; 64];
    let mut v_b1 = vec![0.0f64; 64];
    let mut m_w2 = vec![0.0f64; 4096];
    let mut v_w2 = vec![0.0f64; 4096];
    let mut m_b2 = vec![0.0f64; 64];
    let mut v_b2 = vec![0.0f64; 64];
    let mut m_w3 = vec![0.0f64; 64];
    let mut v_w3 = vec![0.0f64; 64];
    let mut m_b3 = 0.0f64;
    let mut v_b3 = 0.0f64;

    let mut g_w1 = vec![0.0f64; 4096];
    let mut g_b1 = vec![0.0f64; 64];
    let mut g_w2 = vec![0.0f64; 4096];
    let mut g_b2 = vec![0.0f64; 64];
    let mut g_w3 = vec![0.0f64; 64];
    let mut g_b3: f64;

    let mut epochs_run = 0usize;
    let mut cur_loss = init_eval.loss;

    for epoch in 1..=max_epochs {
        if cur_loss <= target_loss && evaluate_groups(&working, groups).correct_groups == valid.len() {
            break;
        }
        epochs_run = epoch;
        g_w1.fill(0.0);
        g_b1.fill(0.0);
        g_w2.fill(0.0);
        g_b2.fill(0.0);
        g_w3.fill(0.0);
        g_b3 = 0.0;

        let mut total_w = 0.0f64;
        let mut weighted_loss = 0.0f64;

        for g in &valid {
            total_w += g.weight;
            let traces: Vec<Trace64> = g.candidates.iter().map(|c| forward_trace64(&working, &c.features)).collect();
            let all_scores: Vec<f64> = traces.iter().map(|t| t.score).collect();
            let allowed_scores: Vec<f64> = traces
                .iter()
                .enumerate()
                .filter_map(|(i, t)| if g.candidates[i].allowed { Some(t.score) } else { None })
                .collect();
            let l_all = log_sum_exp(&all_scores);
            let l_allow = log_sum_exp(&allowed_scores);
            weighted_loss += (l_all - l_allow) * g.weight;

            for (c_idx, cand) in g.candidates.iter().enumerate() {
                let tr = &traces[c_idx];
                let p_all = (tr.score - l_all).exp();
                let p_allow = if cand.allowed { (tr.score - l_allow).exp() } else { 0.0 };
                let d_score = (p_all - p_allow) * g.weight;
                if d_score.abs() < 1e-15 {
                    continue;
                }

                g_b3 += d_score;
                let mut d_h2 = [0.0f64; 64];
                for i in 0..64 {
                    g_w3[i] += d_score * tr.h2[i];
                    if tr.z2[i] > 0.0 {
                        d_h2[i] = d_score * working.wout[i];
                    }
                }

                let mut d_h1 = [0.0f64; 64];
                for i in 0..64 {
                    let dz2 = d_h2[i];
                    if dz2 == 0.0 {
                        continue;
                    }
                    g_b2[i] += dz2;
                    let base_idx = i * 64;
                    for j in 0..64 {
                        g_w2[base_idx + j] += dz2 * tr.h1[j];
                        if tr.z1[j] > 0.0 {
                            d_h1[j] += dz2 * working.w2[base_idx + j];
                        }
                    }
                }

                for i in 0..64 {
                    let dz1 = d_h1[i];
                    if dz1 == 0.0 {
                        continue;
                    }
                    g_b1[i] += dz1;
                    let base_idx = i * 64;
                    for j in 0..64 {
                        let xj = cand.features[j];
                        if xj != 0.0 {
                            g_w1[base_idx + j] += dz1 * xj;
                        }
                    }
                }
            }
        }

        let inv_w = if total_w > 0.0 { 1.0 / total_w } else { 1.0 };
        cur_loss = weighted_loss * inv_w;
        let bc1 = 1.0 - beta1.powi(epoch as i32);
        let bc2 = 1.0 - beta2.powi(epoch as i32);

        let adam_step = |param: &mut [f64],
                         base_p: &[f64],
                         grad: &[f64],
                         m: &mut [f64],
                         v: &mut [f64]| {
            for i in 0..param.len() {
                let gi = grad[i] * inv_w + anchor_l2 * (param[i] - base_p[i]);
                m[i] = beta1 * m[i] + (1.0 - beta1) * gi;
                v[i] = beta2 * v[i] + (1.0 - beta2) * gi * gi;
                let m_hat = m[i] / bc1;
                let v_hat = v[i] / bc2;
                param[i] -= (lr * m_hat) / (v_hat.sqrt() + eps);
            }
        };

        adam_step(&mut working.w1, &base.w1, &g_w1, &mut m_w1, &mut v_w1);
        adam_step(&mut working.b1, &base.b1, &g_b1, &mut m_b1, &mut v_b1);
        adam_step(&mut working.w2, &base.w2, &g_w2, &mut m_w2, &mut v_w2);
        adam_step(&mut working.b2, &base.b2, &g_b2, &mut m_b2, &mut v_b2);
        adam_step(&mut working.wout, &base.wout, &g_w3, &mut m_w3, &mut v_w3);
        {
            let gi = g_b3 * inv_w + anchor_l2 * (working.bout - base.bout);
            m_b3 = beta1 * m_b3 + (1.0 - beta1) * gi;
            v_b3 = beta2 * v_b3 + (1.0 - beta2) * gi * gi;
            working.bout -= (lr * (m_b3 / bc1)) / ((v_b3 / bc2).sqrt() + eps);
        }
    }

    let final_eval = evaluate_groups(&working, groups);
    let bytes = serialize_nnbin(&working)?;
    let model = parse_nnbin_bytes(&bytes)?;
    Ok(TrainOutcome {
        model,
        initial_loss: init_eval.loss,
        final_loss: final_eval.loss,
        initial_accuracy: init_eval.accuracy,
        final_accuracy: final_eval.accuracy,
        epochs_run,
    })
}
