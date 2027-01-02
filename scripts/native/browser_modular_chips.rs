// Modular per-operator NNBIN v2 FiLM (16 + 64) micro-chip runtime, permutation-invariant
// pure-viewport projector, blessed cartridge synchronizer, and StepCausalWitness + ZeroRiskSurvival
// partial-episode foundry harvester for nn-browser.
//
// Invariants:
// 1. Zero URL strings, zero CSS selectors, zero source_family tokens, and zero vault:// secret
//    payloads ever enter g[0..15], x[0..63], or foundry blobs/<sha256>.json.
// 2. Four orthogonal ~102 KB NNBIN v2 FiLM cartridges handle competitive pools (legal_count >= 2):
//    - op-slot-bind
//    - op-trigger-actuate
//    - op-card-disambig
//    - op-stack-and-phase
// 3. Pool mean/max contrasts and spatial ordinals are computed over canonically ordered multisets
//    (f64::total_cmp) so candidate vector projection is 100% permutation-invariant (0.0 ULP drift).

use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use crate::browser_features::{ActionCandidate, DecisionContext, ElementSnapshot};
use crate::browser_schema::{BrowserDb, SqlParam};
use crate::browser_tables::{BrowserOp, SlotRole};
use nn_native::film;
use nn_native::json::{escape_json_str, parse_json};
use nn_native::nnbin::{
    self, Model, COND_DIM, FILM_FLAG_L1, FILM_FLAG_L2, FORMAT_VERSION_V2, HEAD_KIND_POLICY,
};
use nn_native::policy;
use nn_native::sha256::sha256_hex;

pub const DEFAULT_BROWSER_FOUNDRY_DIR: &str = "/Volumes/Intel/nn-browser-foundry";
pub const BROWSER_MODULAR_FILM_ENCODER_V2: &str = "nnanything.browser.modular-film.encoder.v2";

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum BrowserChipId {
    SlotBind,
    TriggerActuate,
    CardDisambig,
    StackAndPhase,
}

impl BrowserChipId {
    pub const ALL: [Self; 4] = [
        Self::SlotBind,
        Self::TriggerActuate,
        Self::CardDisambig,
        Self::StackAndPhase,
    ];

    pub fn from_wire(raw: &str) -> Option<Self> {
        BROWSER_CARTRIDGES
            .iter()
            .find(|row| row.wire == raw.trim())
            .map(|row| row.id)
    }
}

#[derive(Clone, Copy, Debug)]
pub struct BrowserCartridgeSpec {
    pub id: BrowserChipId,
    pub wire: &'static str,
    pub encoder_version: &'static str,
    pub topology: &'static str,
}

// @table:protocols
pub const BROWSER_CARTRIDGES: &[BrowserCartridgeSpec] = &[
    BrowserCartridgeSpec {
        id: BrowserChipId::SlotBind,
        wire: "op-slot-bind",
        encoder_version: BROWSER_MODULAR_FILM_ENCODER_V2,
        topology: "nnbrowser-op-slot-bind-sese-0.1.0",
    },
    BrowserCartridgeSpec {
        id: BrowserChipId::TriggerActuate,
        wire: "op-trigger-actuate",
        encoder_version: BROWSER_MODULAR_FILM_ENCODER_V2,
        topology: "nnbrowser-op-trigger-actuate-sese-0.1.0",
    },
    BrowserCartridgeSpec {
        id: BrowserChipId::CardDisambig,
        wire: "op-card-disambig",
        encoder_version: BROWSER_MODULAR_FILM_ENCODER_V2,
        topology: "nnbrowser-op-card-disambig-sese-0.1.0",
    },
    BrowserCartridgeSpec {
        id: BrowserChipId::StackAndPhase,
        wire: "op-stack-and-phase",
        encoder_version: BROWSER_MODULAR_FILM_ENCODER_V2,
        topology: "nnbrowser-op-stack-and-phase-sese-0.1.0",
    },
];

pub fn lookup_cartridge_spec(id: BrowserChipId) -> Result<BrowserCartridgeSpec, String> {
    let rows = appsdk_table_engine::decide(
        BROWSER_CARTRIDGES,
        appsdk_table_engine::Mode::Unique,
        |row| row.id == id,
        |row| Ok(*row),
    )?;
    Ok(rows[0])
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct BrowserChipPermissionRow {
    pub actor: &'static str,
    pub channel: &'static str,
    pub target: &'static str,
    pub effect: &'static str,
    pub guard: &'static str,
}

// @table:permissions module=nn-browser-modular-chips
pub const BROWSER_CHIP_PERMISSIONS: &[BrowserChipPermissionRow] = &[
    BrowserChipPermissionRow {
        actor: "nn-browser-cli",
        channel: "local-chips",
        target: "SlotBind",
        effect: "Pure",
        guard: "verified_nnbin_v2_header_and_5gate_receipt",
    },
    BrowserChipPermissionRow {
        actor: "nn-browser-cli",
        channel: "local-chips",
        target: "TriggerActuate",
        effect: "Pure",
        guard: "verified_nnbin_v2_header_and_5gate_receipt",
    },
    BrowserChipPermissionRow {
        actor: "nn-browser-cli",
        channel: "local-chips",
        target: "CardDisambig",
        effect: "Pure",
        guard: "verified_nnbin_v2_header_and_5gate_receipt",
    },
    BrowserChipPermissionRow {
        actor: "nn-browser-cli",
        channel: "local-chips",
        target: "StackAndPhase",
        effect: "Pure",
        guard: "verified_nnbin_v2_header_and_5gate_receipt",
    },
];
// @endtable

// @table:decisions object=BrowserDecision module=nn-browser
const BROWSER_CHIP_DIR_POLICIES: &[((bool, bool), bool)] = &[
    ((true, true), true),
    ((true, false), true),
    ((false, true), false),
    ((false, false), true),
];

pub fn should_enable_browser_chips(
    explicit_chips_dir: bool,
    explicit_single_table_model: bool,
) -> Result<bool, String> {
    let rows = appsdk_table_engine::decide(
        BROWSER_CHIP_DIR_POLICIES,
        appsdk_table_engine::Mode::Unique,
        |r| r.0 == (explicit_chips_dir, explicit_single_table_model),
        |r| Ok(r.1),
    )?;
    Ok(rows[0])
}

// @table:decisions object=BrowserDecision module=nn-browser
// (has_competing_slot_inputs, has_competing_cards, has_cross_op_phase) -> BrowserChipId
const BROWSER_CHIP_ROUTE_RULES: &[([Option<bool>; 3], BrowserChipId)] = &[
    ([Some(true), None, None], BrowserChipId::SlotBind),
    ([Some(false), Some(true), None], BrowserChipId::CardDisambig),
    ([Some(false), Some(false), Some(true)], BrowserChipId::StackAndPhase),
    ([Some(false), Some(false), Some(false)], BrowserChipId::TriggerActuate),
];

pub fn decide_browser_chip_route(
    has_competing_slot_inputs: bool,
    has_competing_cards: bool,
    has_cross_op_phase: bool,
) -> Result<BrowserChipId, String> {
    let facts = [
        has_competing_slot_inputs,
        has_competing_cards,
        has_cross_op_phase,
    ];
    let rows = appsdk_table_engine::decide(
        BROWSER_CHIP_ROUTE_RULES,
        appsdk_table_engine::Mode::Unique,
        |row| {
            row.0
                .iter()
                .zip(facts)
                .all(|(need, val)| need.is_none_or(|v| v == val))
        },
        |row| Ok(row.1),
    )?;
    Ok(rows[0])
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BrowserScoringBackend {
    SingleTableV1Trunk,
    ModularFilmV2Chip,
}

// @table:decisions object=BrowserDecision module=nn-browser
const BROWSER_SCORING_BACKEND_RULES: &[((bool, bool), BrowserScoringBackend)] = &[
    ((false, false), BrowserScoringBackend::SingleTableV1Trunk),
    ((false, true), BrowserScoringBackend::SingleTableV1Trunk),
    ((true, false), BrowserScoringBackend::SingleTableV1Trunk),
    ((true, true), BrowserScoringBackend::ModularFilmV2Chip),
];

pub fn decide_scoring_backend(
    chip_loaded: bool,
    is_competing_pool: bool,
) -> Result<BrowserScoringBackend, String> {
    let rows = appsdk_table_engine::decide(
        BROWSER_SCORING_BACKEND_RULES,
        appsdk_table_engine::Mode::Unique,
        |r| r.0 == (chip_loaded, is_competing_pool),
        |r| Ok(r.1),
    )?;
    Ok(rows[0])
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StepHarvestDisposition {
    RejectIncompleteObs,
    RejectRiskTainted,
    SkipNonCompeting,
    AdmitPositiveCausalStep,
    AdmitHardNegativeNoEffect,
    SkipNeutralStep,
}

// @table:decisions object=BrowserDecision module=nn-browser
// Dual-Gate supervision (StepCausalWitness ^ ZeroRiskSurvival) rescuing valid steps from
// partial/paused episodes without requiring whole-episode status == Achieved.
// Facts: [obs_clean, zero_risk_survival, legal_competing, executed_no_effect_zero, step_causal_progress]
const STEP_CAUSAL_SUPERVISION_RULES: &[([Option<bool>; 5], StepHarvestDisposition)] = &[
    ([Some(false), None, None, None, None], StepHarvestDisposition::RejectIncompleteObs),
    ([Some(true), Some(false), None, None, None], StepHarvestDisposition::RejectRiskTainted),
    ([Some(true), Some(true), Some(false), None, None], StepHarvestDisposition::SkipNonCompeting),
    ([Some(true), Some(true), Some(true), Some(true), Some(true)], StepHarvestDisposition::AdmitPositiveCausalStep),
    ([Some(true), Some(true), Some(true), Some(true), Some(false)], StepHarvestDisposition::SkipNeutralStep),
    ([Some(true), Some(true), Some(true), Some(false), None], StepHarvestDisposition::AdmitHardNegativeNoEffect),
];

pub fn decide_step_harvest(
    obs_clean: bool,
    zero_risk_survival: bool,
    legal_competing: bool,
    executed_with_effect: bool,
    step_causal_progress: bool,
) -> Result<StepHarvestDisposition, String> {
    let facts = [
        obs_clean,
        zero_risk_survival,
        legal_competing,
        executed_with_effect,
        step_causal_progress,
    ];
    let rows = appsdk_table_engine::decide(
        STEP_CAUSAL_SUPERVISION_RULES,
        appsdk_table_engine::Mode::Unique,
        |row| {
            row.0
                .iter()
                .zip(facts)
                .all(|(need, val)| need.is_none_or(|v| v == val))
        },
        |row| Ok(row.1),
    )?;
    Ok(rows[0])
}

// @table:decisions object=BrowserDecision module=nn-browser
const BROWSER_EVALUATOR_AUTH: &[(Option<bool>, bool)] = &[
    (Some(true), true),
    (Some(false), false),
    (None, false),
];

pub fn authorize_browser_evaluator_receipt(
    spec: &BrowserCartridgeSpec,
    allowed: Option<bool>,
) -> Result<(), String> {
    let rows = appsdk_table_engine::decide(
        BROWSER_EVALUATOR_AUTH,
        appsdk_table_engine::Mode::Unique,
        |r| r.0 == allowed,
        |r| Ok(r.1),
    )?;
    if rows[0] {
        Ok(())
    } else {
        Err(format!(
            "UNBLESSED_CARTRIDGE_REFUSED ({}): receipt_evaluator.json has allowed != true",
            spec.wire
        ))
    }
}

type CartridgeCheckRow = (
    fn(&BrowserCartridgeSpec, &Model) -> bool,
    fn(&BrowserCartridgeSpec, &Model) -> Result<(), String>,
);

// @table:decisions object=BrowserDecision module=nn-browser
const BROWSER_CARTRIDGE_REJECTIONS: &[CartridgeCheckRow] = &[
    (
        |_, model| model.format_version != FORMAT_VERSION_V2,
        |spec, model| {
            Err(format!(
                "CHIP_FORMAT_UNSUPPORTED ({}): expected NNBIN v2, got v{}",
                spec.wire, model.format_version
            ))
        },
    ),
    (
        |_, model| model.cond_dim != COND_DIM,
        |spec, model| {
            Err(format!(
                "CHIP_COND_DIM_MISMATCH ({}): expected {}, got {}",
                spec.wire, COND_DIM, model.cond_dim
            ))
        },
    ),
    (
        |_, model| model.head_kind != HEAD_KIND_POLICY,
        |spec, model| {
            Err(format!(
                "CHIP_HEAD_KIND_MISMATCH ({}): expected policy head 0, got {}",
                spec.wire, model.head_kind
            ))
        },
    ),
    (
        |_, model| model.film_flags & (FILM_FLAG_L1 | FILM_FLAG_L2) == 0,
        |spec, _| {
            Err(format!(
                "CHIP_FILM_DISABLED ({}): v2 cartridge must enable FiLM modulation flags",
                spec.wire
            ))
        },
    ),
    (
        |spec, model| model.model_id != spec.wire,
        |spec, model| {
            Err(format!(
                "CHIP_IDENTITY_MISMATCH: expected modelId '{}', got '{}'",
                spec.wire, model.model_id
            ))
        },
    ),
    (
        |spec, model| model.encoder_version != spec.encoder_version,
        |spec, model| {
            Err(format!(
                "CHIP_ENCODER_MISMATCH ({}): expected '{}', got '{}'",
                spec.wire, spec.encoder_version, model.encoder_version
            ))
        },
    ),
    (|_, _| true, |_, _| Ok(())),
];

pub fn validate_browser_cartridge_bytes(
    spec: &'static BrowserCartridgeSpec,
    bytes: &[u8],
) -> Result<Model, String> {
    let model = nnbin::parse_nnbin_bytes(bytes)
        .map_err(|e| format!("CHIP_MODEL_INVALID ({}): {e}", spec.wire))?;
    let rows = appsdk_table_engine::decide(
        BROWSER_CARTRIDGE_REJECTIONS,
        appsdk_table_engine::Mode::Ordered,
        |r| r.0(spec, &model),
        |r| Ok(r.1(spec, &model)),
    )?;
    let Some(first) = rows.into_iter().next() else {
        return Err("CHIP_VALIDATION_TABLE_EMPTY".into());
    };
    first.map(|()| model)
}

// @table:decisions object=BrowserDecision module=nn-browser
// (chip_loaded, explicit_chips_dir) -> observability source string
const CHIP_SOURCE_RULES: &[((bool, bool), &'static str)] = &[
    ((true, true), "explicit_chips"),
    ((true, false), "local_chips"),
    ((false, true), "missing_explicit"),
    ((false, false), "embedded_fallback"),
];

pub fn chip_source_kind(loaded: bool, explicit_dir: bool) -> Result<&'static str, String> {
    let rows = appsdk_table_engine::decide(
        CHIP_SOURCE_RULES,
        appsdk_table_engine::Mode::Unique,
        |r| r.0 == (loaded, explicit_dir),
        |r| Ok(r.1),
    )?;
    Ok(rows[0])
}

// @table:protocols object=BrowserDecision module=nn-browser
// Canonical calibration sidecar field aliases across chip-calibration.v1 and browser-operator-cartridge.calib.v1
const CALIB_DIGEST_FIELD_ALIASES: &[&str] = &["candidateDigest", "digest"];
const CALIB_ECE_FIELD_ALIASES: &[&str] = &["eceAfter", "ece_after"];

#[derive(Clone, Debug, Default)]
pub struct ParsedChipCalibration {
    pub loaded: bool,
    pub temperature: f64,
    pub calib_sha256: Option<String>,
    pub ece_after: Option<f64>,
    pub digest_matches: Option<bool>,
}

fn lookup_first_str<'a>(val: &'a nn_native::json::JsonVal, aliases: &[&str]) -> Option<&'a str> {
    aliases.iter().find_map(|k| val.field_str(k))
}

fn lookup_first_f64(val: &nn_native::json::JsonVal, aliases: &[&str]) -> Option<f64> {
    aliases.iter().find_map(|k| val.field_f64(k))
}

pub fn parse_chip_calibration(txt: &str, expected_digest: &str) -> ParsedChipCalibration {
    let calib_sha256 = Some(sha256_hex(txt.as_bytes()));
    let Ok(val) = parse_json(txt) else {
        return ParsedChipCalibration {
            loaded: false,
            temperature: 1.0,
            calib_sha256,
            ece_after: None,
            digest_matches: Some(false),
        };
    };
    let temperature = val
        .field_f64("temperature")
        .filter(|t| t.is_finite() && *t > 1e-6)
        .unwrap_or(1.0);
    let ece_after = lookup_first_f64(&val, CALIB_ECE_FIELD_ALIASES).filter(|v| v.is_finite());
    let digest_matches = lookup_first_str(&val, CALIB_DIGEST_FIELD_ALIASES)
        .map(|d| d.trim().eq_ignore_ascii_case(expected_digest.trim()));
    ParsedChipCalibration {
        loaded: true,
        temperature,
        calib_sha256,
        ece_after,
        digest_matches,
    }
}

pub fn validate_browser_chip_policies() -> Result<(), String> {
    for id in BrowserChipId::ALL {
        lookup_cartridge_spec(id)?;
    }
    for bits in 0..4usize {
        should_enable_browser_chips(bits & 1 != 0, bits & 2 != 0)?;
        decide_scoring_backend(bits & 1 != 0, bits & 2 != 0)?;
        chip_source_kind(bits & 1 != 0, bits & 2 != 0)?;
    }
    for bits in 0..8usize {
        decide_browser_chip_route(bits & 1 != 0, bits & 2 != 0, bits & 4 != 0)?;
    }
    for bits in 0..32usize {
        decide_step_harvest(
            bits & 1 != 0,
            bits & 2 != 0,
            bits & 4 != 0,
            bits & 8 != 0,
            bits & 16 != 0,
        )?;
    }
    Ok(())
}

#[derive(Clone, Debug)]
pub struct LoadedBrowserChip {
    pub spec: &'static BrowserCartridgeSpec,
    pub path: PathBuf,
    pub bytes_len: usize,
    pub source: &'static str,
    pub sha256: String,
    pub calib_loaded: bool,
    pub calib_sha256: Option<String>,
    pub calib_ece_after: Option<f64>,
    pub calib_digest_matches: Option<bool>,
    pub temperature: f64,
    pub model: Model,
}

#[derive(Clone, Debug, Default)]
pub struct BrowserChipBundle {
    pub chips_dir: PathBuf,
    pub explicit_dir: bool,
    pub chips: BTreeMap<BrowserChipId, LoadedBrowserChip>,
}

impl BrowserChipBundle {
    pub fn load_from_dir(chips_dir: PathBuf, explicit_dir: bool) -> Result<Self, String> {
        if !chips_dir.exists() {
            if explicit_dir {
                return Err(format!("CHIPS_DIR_NOT_FOUND: {}", chips_dir.display()));
            }
            return Ok(Self {
                chips_dir,
                explicit_dir,
                chips: BTreeMap::new(),
            });
        }
        if !chips_dir.is_dir() {
            return Err(format!("CHIPS_DIR_NOT_A_DIRECTORY: {}", chips_dir.display()));
        }
        let mut chips = BTreeMap::new();
        let source = chip_source_kind(true, explicit_dir)?;
        for spec in BROWSER_CARTRIDGES {
            let primary = chips_dir.join(format!("{}.nnbin", spec.wire));
            let blessed_alt = chips_dir.join(format!("{}.blessed.nnbin", spec.wire));
            let candidate_path = if primary.is_file() {
                Some(primary)
            } else if blessed_alt.is_file() {
                Some(blessed_alt)
            } else {
                None
            };
            let Some(path) = candidate_path else {
                continue;
            };
            let bytes =
                fs::read(&path).map_err(|e| format!("CHIP_READ_FAILED ({}): {e}", path.display()))?;
            let sha256 = sha256_hex(&bytes);
            let model = validate_browser_cartridge_bytes(spec, &bytes)?;
            let calib_path = chips_dir.join(format!("{}.calib.json", spec.wire));
            let calib = fs::read_to_string(&calib_path)
                .map(|txt| parse_chip_calibration(&txt, &sha256))
                .unwrap_or(ParsedChipCalibration {
                    loaded: false,
                    temperature: 1.0,
                    calib_sha256: None,
                    ece_after: None,
                    digest_matches: None,
                });
            chips.insert(
                spec.id,
                LoadedBrowserChip {
                    spec,
                    path,
                    bytes_len: bytes.len(),
                    source,
                    sha256,
                    calib_loaded: calib.loaded,
                    calib_sha256: calib.calib_sha256,
                    calib_ece_after: calib.ece_after,
                    calib_digest_matches: calib.digest_matches,
                    temperature: calib.temperature,
                    model,
                },
            );
        }
        Ok(Self {
            chips_dir,
            explicit_dir,
            chips,
        })
    }

    pub fn get(&self, id: BrowserChipId) -> Option<&LoadedBrowserChip> {
        self.chips.get(&id)
    }

    pub fn len(&self) -> usize {
        self.chips.len()
    }

    pub fn is_empty(&self) -> bool {
        self.chips.is_empty()
    }

    pub fn digest_map(&self) -> BTreeMap<String, Option<String>> {
        let mut out = BTreeMap::new();
        for spec in BROWSER_CARTRIDGES {
            out.insert(
                spec.wire.to_string(),
                self.chips.get(&spec.id).map(|c| c.sha256.clone()),
            );
        }
        out
    }
}

pub fn chip_sources_summary(
    bundle: Option<&BrowserChipBundle>,
    chips_dir: &Path,
    chips_enabled: bool,
) -> serde_json::Value {
    let mut sources = serde_json::Map::new();
    let mut digests = serde_json::Map::new();
    let mut installed = 0usize;
    for spec in BROWSER_CARTRIDGES {
        if let Some(loaded) = bundle.and_then(|b| b.get(spec.id)) {
            installed += 1;
            sources.insert(
                spec.wire.to_string(),
                serde_json::json!({
                    "source": loaded.source,
                    "sha256": loaded.sha256,
                    "path": loaded.path,
                    "bytes": loaded.bytes_len,
                    "temperature": loaded.temperature,
                    "calibLoaded": loaded.calib_loaded,
                    "calibSha256": loaded.calib_sha256,
                    "calibEceAfter": loaded.calib_ece_after,
                    "calibDigestMatches": loaded.calib_digest_matches,
                    "formatVersion": loaded.model.format_version,
                }),
            );
            digests.insert(spec.wire.to_string(), serde_json::json!(loaded.sha256));
        } else {
            let src = if !chips_enabled {
                "disabled"
            } else {
                chip_source_kind(false, bundle.is_some_and(|b| b.explicit_dir))
                    .unwrap_or("embedded_fallback")
            };
            sources.insert(
                spec.wire.to_string(),
                serde_json::json!({
                    "source": src,
                    "sha256": serde_json::Value::Null,
                    "calibLoaded": false,
                }),
            );
            digests.insert(spec.wire.to_string(), serde_json::Value::Null);
        }
    }
    serde_json::json!({
        "chipsDir": chips_dir,
        "chipsEnabled": chips_enabled,
        "installedCount": installed,
        "chipSources": serde_json::Value::Object(sources),
        "chipDigests": serde_json::Value::Object(digests),
    })
}

#[inline]
fn b01(flag: bool) -> f64 {
    if flag {
        1.0
    } else {
        0.0
    }
}

#[inline]
fn clamp01(val: f64) -> f64 {
    if val.is_finite() {
        val.clamp(0.0, 1.0)
    } else {
        0.0
    }
}

fn canonical_sorted_mean(mut vals: Vec<f64>) -> f64 {
    if vals.is_empty() {
        return 0.0;
    }
    vals.sort_by(f64::total_cmp);
    let n = vals.len() as f64;
    vals.into_iter().sum::<f64>() / n
}

fn canonical_max(vals: impl IntoIterator<Item = f64>) -> f64 {
    let mut best = 0.0f64;
    for v in vals {
        if v.is_finite() && v > best {
            best = v;
        }
    }
    best
}

fn op_meta_slot(op: BrowserOp) -> usize {
    match op {
        BrowserOp::MouseClickAt | BrowserOp::MouseHoverAt => 0,
        BrowserOp::KeyTypeText | BrowserOp::KeyPressCombo => 1,
        BrowserOp::ExtractViewportBatch => 2,
        BrowserOp::WheelScroll => 3,
        BrowserOp::BrowserNavOp => 4,
        BrowserOp::WaitVisualSettle | BrowserOp::ObserveViewport => 5,
        BrowserOp::StopAchieved => 6,
        BrowserOp::PauseNeedsHuman | BrowserOp::StopUnachievable => 7,
    }
}

fn has_word_cue(label: &str, cues: &[&str]) -> bool {
    let low = label.to_ascii_lowercase();
    cues.iter().any(|w| low.contains(w))
}

pub fn classify_decision_chip(
    ctx: &DecisionContext,
    candidates: &[ActionCandidate],
) -> Result<BrowserChipId, String> {
    let elem_by_key: BTreeMap<&str, &ElementSnapshot> =
        ctx.elements.iter().map(|e| (e.elem_key.as_str(), e)).collect();
    let legal: Vec<&ActionCandidate> = candidates.iter().filter(|c| c.gate_allowed).collect();

    let slot_like_count = legal
        .iter()
        .filter(|c| {
            c.op == BrowserOp::MouseClickAt
                && elem_by_key.get(c.target_elem_key.as_str()).is_some_and(|e| {
                    e.editable
                        || matches!(
                            e.role.as_str(),
                            "textbox" | "searchbox" | "checkbox" | "switch" | "tab" | "option" | "menuitem"
                        )
                })
        })
        .count();
    let pending_slot_or_cascade = ctx.ledger.iter().any(|c| {
        c.status != "satisfied" && c.cond_kind == "fill_slot"
    }) || ctx
        .lifecycle
        .as_ref()
        .and_then(|lc| lc.active_slot_role)
        .is_some_and(|r| {
            matches!(
                r,
                SlotRole::Query
                    | SlotRole::Principal
                    | SlotRole::SecretVaultRef
                    | SlotRole::OtpChannelRef
                    | SlotRole::ProfileAttr
                    | SlotRole::ConsentToggle
                    | SlotRole::CascadeOption
                    | SlotRole::RichContent
            )
        });
    let has_competing_slot_inputs = pending_slot_or_cascade && slot_like_count >= 2;

    let mut distinct_containers: BTreeSet<&str> = BTreeSet::new();
    for c in &legal {
        if c.op == BrowserOp::MouseClickAt {
            if let Some(el) = elem_by_key.get(c.target_elem_key.as_str()) {
                if !el.container_elem_key.is_empty() && !el.editable {
                    distinct_containers.insert(el.container_elem_key.as_str());
                }
            }
        }
    }
    let has_competing_cards = distinct_containers.len() >= 2;

    let mut distinct_ops: BTreeSet<usize> = BTreeSet::new();
    for c in &legal {
        distinct_ops.insert(c.op.index());
    }
    let has_cross_op_phase = distinct_ops.len() >= 2;

    decide_browser_chip_route(
        has_competing_slot_inputs,
        has_competing_cards,
        has_cross_op_phase,
    )
}

/// Pure-viewport, 100% permutation-invariant `16 + 64` FiLM tensor projection
/// (`nnanything.browser.modular-film.encoder.v2`).
pub fn project_browser_boundary(
    chip_id: BrowserChipId,
    ctx: &DecisionContext,
    candidates: &[ActionCandidate],
) -> ([f64; COND_DIM], Vec<[f64; 64]>) {
    let vw = ctx.frame.vw.max(1.0);
    let vh = ctx.frame.vh.max(1.0);
    let steps_ratio = clamp01(ctx.step_idx.max(0) as f64 / ctx.max_steps.max(1) as f64);
    let budget_tight = (1.0 - steps_ratio) <= 0.25 || ctx.max_steps <= 4;

    let mut total_req = 0usize;
    let mut sat_req = 0usize;
    let mut pending_fill = 0usize;
    let mut pending_click = 0usize;
    let mut pending_extract = 0usize;
    let mut pending_drill = 0usize;
    for c in &ctx.ledger {
        if c.required {
            total_req += 1;
            if matches!(c.status.as_str(), "satisfied" | "satisfied_at_bottom") {
                sat_req += 1;
            }
        }
        if c.status != "satisfied" {
            match c.cond_kind.as_str() {
                "fill_slot" => pending_fill += 1,
                "click_target" => pending_click += 1,
                "extract_items" if c.target_count > c.current_count => pending_extract += 1,
                "drill_cards" if c.target_count > c.current_count => pending_drill += 1,
                _ => {}
            }
        }
    }
    let sat_ratio = clamp01(sat_req as f64 / total_req.max(1) as f64);
    let all_req_sat = total_req > 0 && sat_req == total_req;
    let lc_opt = ctx.lifecycle.as_ref();
    let active_role = lc_opt.and_then(|lc| lc.active_slot_role);

    // 1. Build 16-dim FiLM Goal Condition Vector g[0..15]
    let mut goal = [0.0f64; COND_DIM];
    match chip_id {
        BrowserChipId::SlotBind => {
            match active_role {
                Some(SlotRole::Query) => goal[0] = 1.0,
                Some(SlotRole::Principal) => goal[1] = 1.0,
                Some(SlotRole::SecretVaultRef) => goal[2] = 1.0,
                Some(SlotRole::OtpChannelRef) => goal[3] = 1.0,
                Some(SlotRole::ProfileAttr) => goal[4] = 1.0,
                Some(SlotRole::ConsentToggle) => goal[5] = 1.0,
                Some(SlotRole::CascadeOption) => goal[6] = 1.0,
                Some(SlotRole::RichContent) => goal[7] = 1.0,
                _ => {
                    if let Some(fc) = ctx
                        .ledger
                        .iter()
                        .find(|c| c.cond_kind == "fill_slot" && c.status != "satisfied")
                    {
                        if crate::browser_tables::is_secret_slot_name(&fc.slot_name) {
                            if fc.slot_name.to_ascii_lowercase().contains("otp") {
                                goal[3] = 1.0;
                            } else {
                                goal[2] = 1.0;
                            }
                        } else if matches!(
                            fc.slot_name.to_ascii_lowercase().as_str(),
                            "q" | "query" | "search" | "keyword"
                        ) {
                            goal[0] = 1.0;
                        } else {
                            goal[1] = 1.0;
                        }
                    } else {
                        goal[1] = 1.0;
                    }
                }
            }
            goal[8] = b01(lc_opt.is_some_and(|lc| lc.validation_error_count > 0));
            goal[9] = 1.0;
        }
        BrowserChipId::TriggerActuate => {
            let want_upload = lc_opt.is_some_and(|lc| lc.active_click_attachment)
                || active_role == Some(SlotRole::AttachmentTrigger);
            let want_artifact = lc_opt.is_some_and(|lc| lc.active_click_artifact);
            let want_sustained = lc_opt.is_some_and(|lc| lc.active_click_sustained);
            let want_armed = lc_opt.is_some_and(|lc| lc.active_click_armed);
            let want_reveal = lc_opt.is_some_and(|lc| lc.cascade_click_missing)
                || !crate::browser_features::missing_required_slots(&ctx.ledger, &ctx.elements)
                    .is_empty();
            if ctx.frame.has_blocking_modal {
                goal[6] = 1.0;
            } else if want_upload {
                goal[2] = 1.0;
            } else if want_artifact {
                goal[3] = 1.0;
            } else if want_sustained {
                goal[4] = 1.0;
            } else if want_armed {
                goal[5] = 1.0;
            } else if want_reveal {
                goal[1] = 1.0;
            } else {
                goal[0] = 1.0;
            }
            goal[7] = b01(!ctx.allow_nav_back);
        }
        BrowserChipId::CardDisambig => {
            let prefer_media = lc_opt.is_some_and(|lc| lc.prefer_media_card);
            let prefer_compact = lc_opt.is_some_and(|lc| lc.prefer_compact_card);
            if prefer_media {
                goal[1] = 1.0;
            } else if prefer_compact {
                goal[5] = 1.0;
            } else {
                goal[0] = 1.0;
                goal[2] = 1.0;
            }
            goal[3] = b01(lc_opt.is_some_and(|lc| lc.active_click_sustained));
            goal[4] = 1.0;
        }
        BrowserChipId::StackAndPhase => {
            let in_detail = ctx.frame.stack_depth > 1
                || ctx.frame.has_blocking_modal
                || ctx.cruise.as_ref().is_some_and(|cr| cr.in_same_tab_detail);
            let stream_wait = lc_opt
                .is_some_and(|lc| lc.monotonic_stream_active || lc.armed_edge_waiting)
                || ctx.frame.visual_loading
                || ctx.frame.inflight_mutations > 0;
            if all_req_sat {
                goal[5] = 1.0;
            } else if stream_wait {
                goal[3] = 1.0;
            } else if in_detail && pending_extract == 0 {
                goal[2] = 1.0;
            } else if pending_drill > 0 && !in_detail {
                goal[1] = 1.0;
            } else if pending_fill + pending_click > 0 {
                goal[4] = 1.0;
            } else {
                goal[0] = 1.0;
            }
            goal[6] = b01(budget_tight);
        }
    }

    // 2. Precompute permutation-invariant pool statistics strictly from the legal pool & viewport set
    let elem_by_key: BTreeMap<&str, &ElementSnapshot> =
        ctx.elements.iter().map(|e| (e.elem_key.as_str(), e)).collect();

    let legal_cands: Vec<&ActionCandidate> = candidates.iter().filter(|c| c.gate_allowed).collect();
    let legal_count = legal_cands.len();
    let pool_utilities: Vec<f64> = legal_cands
        .iter()
        .map(|c| clamp01(c.features[63]))
        .collect();
    let pool_mean_util = canonical_sorted_mean(pool_utilities.clone());
    let pool_max_util = canonical_max(pool_utilities);

    let mut editable_coords: Vec<(f64, f64)> = ctx
        .elements
        .iter()
        .filter(|e| e.editable && e.exposure_state == "exposed")
        .map(|e| (e.clipped_y, e.clipped_x))
        .collect();
    editable_coords.sort_by(|a, b| a.0.total_cmp(&b.0).then(a.1.total_cmp(&b.1)));
    editable_coords.dedup_by(|a, b| (a.0 - b.0).abs() < 1e-6 && (a.1 - b.1).abs() < 1e-6);

    let mut card_ys: Vec<f64> = Vec::new();
    let mut card_areas: Vec<f64> = Vec::new();
    let mut card_goals: Vec<f64> = Vec::new();
    let mut seen_card_containers: BTreeSet<&str> = BTreeSet::new();
    for c in &legal_cands {
        if c.op == BrowserOp::MouseClickAt {
            if let Some(el) = elem_by_key.get(c.target_elem_key.as_str()) {
                if !el.container_elem_key.is_empty()
                    && seen_card_containers.insert(el.container_elem_key.as_str())
                {
                    let sibs: Vec<&ElementSnapshot> = ctx
                        .elements
                        .iter()
                        .filter(|s| s.container_elem_key == el.container_elem_key)
                        .collect();
                    let min_y = sibs
                        .iter()
                        .map(|s| s.clipped_y)
                        .fold(el.clipped_y, f64::min);
                    let total_area: f64 = sibs.iter().map(|s| s.clipped_w * s.clipped_h).sum();
                    let max_g = sibs
                        .iter()
                        .map(|s| s.goal_match_score)
                        .fold(el.goal_match_score, f64::max);
                    card_ys.push(min_y);
                    card_areas.push(total_area);
                    card_goals.push(max_g);
                }
            }
        }
    }
    let card_min_y = card_ys
        .iter()
        .copied()
        .fold(f64::INFINITY, f64::min);
    let card_mean_area = canonical_sorted_mean(card_areas);
    let card_max_goal = canonical_max(card_goals);

    let uncollected_items = ctx
        .elements
        .iter()
        .filter(|e| {
            e.exposure_state == "exposed"
                && e.surface_kind == "item"
                && !e.item_key.is_empty()
                && !ctx.collected_item_keys.contains(&e.item_key)
        })
        .count();
    let scroll_remaining = if ctx.frame.max_scroll_y <= 1.0 {
        0.0
    } else {
        clamp01((ctx.frame.max_scroll_y - ctx.frame.scroll_y) / ctx.frame.max_scroll_y)
    };
    let any_goal_click_visible = legal_cands.iter().any(|c| {
        c.op == BrowserOp::MouseClickAt
            && elem_by_key
                .get(c.target_elem_key.as_str())
                .is_some_and(|e| e.goal_match_score >= 0.5 || e.editable)
    });

    // 3. Project every candidate into x[0..63]
    let mut vectors = Vec::with_capacity(candidates.len());
    for cand in candidates {
        let mut x = [0.0f64; 64];
        let el_opt = if cand.target_elem_key.is_empty() {
            None
        } else {
            elem_by_key.get(cand.target_elem_key.as_str()).copied()
        };
        let cand_util = clamp01(cand.features[63]);

        // --- Slots 0..19: Shared Pure-Viewport Meta-Core ---
        x[op_meta_slot(cand.op)] = 1.0;
        x[8] = steps_ratio;
        x[9] = (legal_count.min(8) as f64) / 8.0;
        x[10] = sat_ratio;
        x[11] = clamp01(((1.0 + ctx.frame.unassessed_count.max(0) as f64).ln()) / 4.0);
        if let Some(el) = el_opt {
            x[12] = clamp01(el.hit_x / vw);
            x[13] = clamp01(el.hit_y / vh);
            x[14] = clamp01(((el.clipped_w * el.clipped_h) / (vw * vh)).sqrt());
            x[15] = clamp01((el.clipped_w / el.clipped_h.max(1.0)) / 8.0);
            let prior = ctx
                .history_by_elem
                .get(&el.elem_key)
                .is_some_and(|h| h.attempted_ops.contains(cand.op.as_str()));
            x[16] = b01(prior);
            x[17] = clamp01(el.goal_match_score);
        } else {
            x[12] = 0.5;
            x[13] = 0.5;
            x[14] = 0.0;
            x[15] = 0.0;
            x[16] = b01(ctx.global_no_effect_ops.contains(cand.op.as_str()));
            x[17] = cand_util;
        }
        x[18] = clamp01(0.5 + 0.5 * (cand_util - pool_mean_util));
        x[19] = clamp01(1.0 - (pool_max_util - cand_util));

        // --- Slots 20..43: Operator-Exclusive Local Structure (44..51 hard-zeroed) ---
        match chip_id {
            BrowserChipId::SlotBind => {
                if let Some(el) = el_opt {
                    let it = el.input_type.to_ascii_lowercase();
                    let rl = el.role.to_ascii_lowercase();
                    let tg = el.tag.to_ascii_lowercase();
                    let norm_y = clamp01(el.hit_y / vh);
                    let ord = editable_coords
                        .iter()
                        .position(|(cy, cx)| {
                            (cy - el.clipped_y).abs() < 1e-6 && (cx - el.clipped_x).abs() < 1e-6
                        });
                    let same_cont_pwd = !el.container_elem_key.is_empty()
                        && ctx.elements.iter().any(|s| {
                            s.container_elem_key == el.container_elem_key
                                && s.input_type.eq_ignore_ascii_case("password")
                        });
                    let same_cont_btn = !el.container_elem_key.is_empty()
                        && ctx.elements.iter().any(|s| {
                            s.container_elem_key == el.container_elem_key
                                && (s.tag == "button" || s.role == "button")
                        });
                    let last_no_eff = ctx
                        .history_by_elem
                        .get(&el.elem_key)
                        .is_some_and(|h| h.last_op_no_effect.contains(cand.op.as_str()));

                    x[20] = b01(el.editable);
                    x[21] = b01(
                        el.editable
                            && tg == "input"
                            && matches!(it.as_str(), "" | "text" | "email"),
                    );
                    x[22] = b01(it == "password");
                    x[23] = b01(
                        matches!(it.as_str(), "number" | "tel" | "otp")
                            || (el.editable && el.clipped_w <= 150.0),
                    );
                    x[24] = b01(it == "search" || rl == "searchbox");
                    x[25] = b01(
                        tg == "textarea"
                            || (el.editable && (tg == "div" || el.clipped_h >= 72.0)),
                    );
                    x[26] = b01(matches!(rl.as_str(), "checkbox" | "switch") || it == "checkbox");
                    x[27] = b01(matches!(rl.as_str(), "tab" | "menuitem" | "option"));
                    x[28] = b01(el.current_value.is_empty());
                    x[29] = b01(!el.current_value.is_empty() && cand.features[36] < 0.5);
                    x[30] = b01((0.06..=0.82).contains(&norm_y));
                    x[31] = b01(norm_y > 0.82);
                    x[32] = b01(ord == Some(0));
                    x[33] = b01(ord == Some(1));
                    x[34] = b01(ord.is_some_and(|o| o >= 2));
                    x[35] = b01(cand.features[35] > 0.5);
                    x[36] = b01(same_cont_pwd);
                    x[37] = b01(same_cont_btn);
                    x[38] = b01(el.in_modal);
                    x[39] = b01(el.aria_expanded == Some(false));
                    x[40] = b01(cand.features[36] > 0.5);
                    x[41] = b01(el.focused);
                    x[42] = b01(el.goal_match_score >= 0.5);
                    x[43] = b01(last_no_eff);
                }
            }
            BrowserChipId::TriggerActuate => {
                if let Some(el) = el_opt {
                    let norm_y = clamp01(el.hit_y / vh);
                    let same_cont_filled = !el.container_elem_key.is_empty()
                        && ctx.elements.iter().any(|s| {
                            s.container_elem_key == el.container_elem_key
                                && s.editable
                                && !s.current_value.is_empty()
                        });
                    let same_cont_editor = !el.container_elem_key.is_empty()
                        && ctx.elements.iter().any(|s| {
                            s.container_elem_key == el.container_elem_key
                                && (s.tag == "textarea" || (s.editable && s.clipped_h >= 72.0))
                        });
                    let prior_clicked = ctx
                        .history_by_elem
                        .get(&el.elem_key)
                        .is_some_and(|h| h.attempted_ops.contains("MOUSE_CLICK_AT"));
                    let last_no_eff = ctx
                        .history_by_elem
                        .get(&el.elem_key)
                        .is_some_and(|h| h.last_op_no_effect.contains("MOUSE_CLICK_AT"));

                    x[20] = b01(el.tag == "button" || el.role == "button");
                    x[21] = b01(el.tag == "a" || el.role == "link");
                    x[22] = b01(el.reveal_hint || el.aria_expanded == Some(false));
                    x[23] = b01(el.surface_kind == "dismiss");
                    x[24] = b01(el.surface_kind == "auth" && !el.editable);
                    x[25] = b01(matches!(el.surface_kind.as_str(), "load_more" | "next_page"));
                    x[26] = b01(cand.op == BrowserOp::MouseHoverAt);
                    x[27] = b01(same_cont_filled);
                    x[28] = b01(same_cont_editor);
                    x[29] = b01(el.clipped_w >= 120.0 && el.clipped_h >= 36.0 && norm_y <= 0.80);
                    x[30] = b01(el.clipped_w <= 96.0 && norm_y <= 0.25);
                    x[31] = b01(norm_y > 0.82);
                    x[32] = b01(el.goal_match_score >= 0.5);
                    x[33] = b01(el.goal_match_score >= 0.75);
                    x[34] = b01(el.container_match_state == "confirmed");
                    x[35] = b01(el.in_modal);
                    x[36] = b01(el.aria_expanded == Some(true));
                    x[37] = b01(el.enabled);
                    x[38] = b01(prior_clicked);
                    x[39] = b01(last_no_eff);
                    x[40] = b01(
                        el.input_type.eq_ignore_ascii_case("file")
                            || has_word_cue(&el.visible_label, &["attach", "upload", "file", "csv"]),
                    );
                    x[41] = b01(has_word_cue(
                        &el.visible_label,
                        &["export", "download", "save", "copy"],
                    ));
                    x[42] = b01(has_word_cue(
                        &el.visible_label,
                        &["check-in", "checkin", "claim", "like", "follow", "collect"],
                    ));
                    x[43] = b01(has_word_cue(
                        &el.visible_label,
                        &["cancel", "reset", "skip", "sponsor", "donate"],
                    ));
                }
            }
            BrowserChipId::CardDisambig => {
                if let Some(el) = el_opt {
                    let has_cont = !el.container_elem_key.is_empty();
                    let sibs: Vec<&ElementSnapshot> = if has_cont {
                        ctx.elements
                            .iter()
                            .filter(|s| s.container_elem_key == el.container_elem_key)
                            .collect()
                    } else {
                        vec![el]
                    };
                    let cont_min_y = sibs
                        .iter()
                        .map(|s| s.clipped_y)
                        .fold(el.clipped_y, f64::min);
                    let cont_area: f64 = sibs.iter().map(|s| s.clipped_w * s.clipped_h).sum();
                    let cont_max_g = sibs
                        .iter()
                        .map(|s| s.goal_match_score)
                        .fold(el.goal_match_score, f64::max);
                    let has_item_sib = sibs
                        .iter()
                        .any(|s| s.surface_kind == "item" || !s.item_key.is_empty());
                    let has_carousel_sib = sibs.iter().any(|s| {
                        s.scrollable_axes != "none" || s.target_slot_name == "carousel_next"
                    });
                    let already_visited = sibs.iter().any(|s| {
                        (!s.item_key.is_empty() && ctx.collected_item_keys.contains(&s.item_key))
                            || ctx
                                .cruise
                                .as_ref()
                                .is_some_and(|cr| cr.drilled_card_keys.contains(&s.item_key))
                    });
                    let has_disabled_sib = sibs.iter().any(|s| !s.enabled);
                    let prior_in_cont = sibs.iter().any(|s| {
                        ctx.history_by_elem
                            .get(&s.elem_key)
                            .is_some_and(|h| !h.attempted_ops.is_empty())
                    });
                    let no_eff_in_cont = sibs.iter().any(|s| {
                        ctx.history_by_elem
                            .get(&s.elem_key)
                            .is_some_and(|h| !h.last_op_no_effect.is_empty())
                    });

                    x[20] = b01(has_cont);
                    x[21] = b01(el.container_match_state == "confirmed");
                    x[22] = b01(el.container_match_state == "none");
                    x[23] = b01(has_item_sib);
                    x[24] = b01(has_carousel_sib);
                    x[25] = clamp01(sibs.len() as f64 / 6.0);
                    x[26] = b01(card_min_y.is_finite() && (cont_min_y - card_min_y).abs() <= 2.0);
                    x[27] = b01(card_min_y.is_finite() && cont_min_y > card_min_y + 2.0);
                    x[28] = b01(already_visited);
                    x[29] = b01(has_disabled_sib);
                    x[30] = b01(!has_disabled_sib && el.enabled);
                    x[31] = b01(card_mean_area > 0.0 && cont_area > card_mean_area * 1.05);
                    x[32] = b01(card_mean_area > 0.0 && cont_area <= card_mean_area * 1.05);
                    x[33] = clamp01(cont_max_g);
                    x[34] = b01(card_max_goal > 0.0 && (cont_max_g - card_max_goal).abs() <= 1e-6);
                    x[35] = b01(el.goal_match_score >= 0.5);
                    x[36] = b01(el.in_modal);
                    x[37] = b01(prior_in_cont);
                    x[38] = b01(no_eff_in_cont);
                }
            }
            BrowserChipId::StackAndPhase => {
                let is_stack_pop = (cand.op == BrowserOp::BrowserNavOp
                    && matches!(cand.nav_kind.as_str(), "close_child_and_pop" | "back"))
                    || (cand.op == BrowserOp::MouseClickAt
                        && cand.gate_reason == "open_modal_dismiss")
                    || (cand.op == BrowserOp::KeyPressCombo && cand.combo_payload == "Escape");
                let stream_or_load = ctx.frame.visual_loading
                    || ctx.frame.inflight_mutations > 0
                    || lc_opt.is_some_and(|lc| lc.monotonic_stream_active || lc.armed_edge_waiting);

                x[20] = b01(cand.op == BrowserOp::ExtractViewportBatch);
                x[21] = b01(cand.op == BrowserOp::MouseClickAt && !is_stack_pop);
                x[22] = b01(cand.op == BrowserOp::WheelScroll && cand.target_elem_key.is_empty());
                x[23] = b01(cand.op == BrowserOp::WheelScroll && !cand.target_elem_key.is_empty());
                x[24] = b01(is_stack_pop);
                x[25] = b01(cand.op == BrowserOp::WaitVisualSettle);
                x[26] = b01(cand.op == BrowserOp::StopAchieved);
                x[27] = b01(cand.op == BrowserOp::BrowserNavOp && cand.nav_kind == "next");
                x[28] = b01(ctx.frame.stack_depth > 1 || ctx.frame.has_blocking_modal);
                x[29] = b01(uncollected_items > 0);
                x[30] = b01(scroll_remaining > 0.005);
                x[31] = b01(
                    cand.op == BrowserOp::WheelScroll
                        && (cand.scroll_dx.abs() > 0.0 || !cand.target_elem_key.is_empty()),
                );
                x[32] = b01(stream_or_load);
                x[33] = b01(any_goal_click_visible);
                x[34] = b01(all_req_sat);
            }
        }

        // --- Slots 52..62: Fail-Closed Missingness Masks ---
        let unobs_cascade = lc_opt.is_some_and(|lc| lc.cascade_click_missing);
        if let Some(el) = el_opt {
            x[52] = b01(!el.editable && el.aria_expanded.is_none());
            x[53] = b01(el.container_elem_key.is_empty());
            x[54] = b01(el.container_match_state == "unresolved");
            x[55] = b01(el.editable && el.target_slot_name.is_empty());
            x[56] = b01(el.visible_label.trim().is_empty());
            x[59] = b01(ctx.frame.max_scroll_y <= 1.0 && el.scrollable_axes == "none");
        } else {
            x[52] = 0.0;
            x[53] = 1.0;
            x[54] = 0.0;
            x[55] = 0.0;
            x[56] = 0.0;
            x[59] = b01(ctx.frame.max_scroll_y <= 1.0);
        }
        x[57] = b01(ctx.frame.unassessed_count > 0);
        x[58] = b01(ctx.frame.unassessed_blocking_gap);
        x[60] = b01(ctx.frame.visual_loading || ctx.frame.inflight_mutations > 0);
        x[61] = b01(lc_opt.is_some_and(|lc| lc.validation_error_count > 0));
        x[62] = b01(unobs_cascade || ctx.frame.unassessed_blocking_gap);

        // --- Slot 63: Constant Bias ---
        x[63] = 1.0;
        vectors.push(x);
    }

    (goal, vectors)
}

/// If a competitive pool (`legal_count >= 2`) is open and the routed `NNBIN v2` FiLM cartridge
/// is installed in `bundle`, ranks the legal pool via `policy::rank64_film` and returns
/// `(chosen_index, chip_wire, chip_digest)`. Returns `Ok(None)` when single-table v1 fallback applies.
pub fn maybe_rank_with_modular_chip(
    bundle: Option<&BrowserChipBundle>,
    ctx: &DecisionContext,
    candidates: &[ActionCandidate],
) -> Result<Option<(usize, &'static str, String)>, String> {
    let legal_count = candidates.iter().filter(|c| c.gate_allowed).count();
    let competing = legal_count >= 2;
    let chip_id = classify_decision_chip(ctx, candidates)?;
    let loaded = bundle.and_then(|b| b.get(chip_id));
    let backend = decide_scoring_backend(loaded.is_some(), competing)?;
    let Some(chip) = loaded.filter(|_| backend == BrowserScoringBackend::ModularFilmV2Chip) else {
        return Ok(None);
    };
    let (goal, vectors) = project_browser_boundary(chip_id, ctx, candidates);
    let slots = candidates
        .iter()
        .zip(vectors.iter())
        .map(|(c, vec)| c.gate_allowed.then_some(vec));
    let chosen_idx =
        policy::rank64_film(&chip.model, &goal, slots, |_, _| {}).map_err(str::to_string)?;
    Ok(Some((
        chosen_idx,
        chip.spec.wire,
        chip.model.digest.clone(),
    )))
}

// ---------------- Cartridge Inspection & Sync ----------------

pub fn inspect_browser_chips(chips_dir: &Path) -> Result<String, String> {
    let bundle = BrowserChipBundle::load_from_dir(chips_dir.to_path_buf(), false)?;
    let mut rows = Vec::new();
    for spec in BROWSER_CARTRIDGES {
        if let Some(loaded) = bundle.get(spec.id) {
            let calib_sha = loaded
                .calib_sha256
                .as_deref()
                .map_or_else(|| "null".to_string(), escape_json_str);
            let calib_ece = loaded
                .calib_ece_after
                .map_or_else(|| "null".to_string(), |v| format!("{v:.6}"));
            let calib_match = loaded
                .calib_digest_matches
                .map_or_else(|| "null".to_string(), |b| b.to_string());
            rows.push(format!(
                "{{\"operatorId\":{},\"installed\":true,\"source\":{},\"path\":{},\"bytes\":{},\"formatVersion\":{},\"condDim\":{},\"filmFlags\":{},\"temperature\":{:.4},\"calibLoaded\":{},\"calibSha256\":{calib_sha},\"calibEceAfter\":{calib_ece},\"calibDigestMatches\":{calib_match},\"encoderVersion\":{},\"digest\":{},\"sha256\":{}}}",
                escape_json_str(spec.wire),
                escape_json_str(loaded.source),
                escape_json_str(&loaded.path.to_string_lossy()),
                loaded.bytes_len,
                loaded.model.format_version,
                loaded.model.cond_dim,
                loaded.model.film_flags,
                loaded.temperature,
                loaded.calib_loaded,
                escape_json_str(&loaded.model.encoder_version),
                escape_json_str(&loaded.model.digest),
                escape_json_str(&loaded.sha256),
            ));
        } else {
            rows.push(format!(
                "{{\"operatorId\":{},\"installed\":false,\"topology\":{}}}",
                escape_json_str(spec.wire),
                escape_json_str(spec.topology),
            ));
        }
    }
    Ok(format!(
        "{{\"schema\":\"nnanything.nn-browser.modular-chips-status.v1\",\"ok\":true,\"chipsDir\":{},\"installedCount\":{},\"registeredOperators\":{},\"chips\":[{}]}}",
        escape_json_str(&chips_dir.to_string_lossy()),
        bundle.len(),
        BROWSER_CARTRIDGES.len(),
        rows.join(","),
    ))
}

pub fn sync_foundry_blessed_browser_chips(
    foundry_dir: &Path,
    chips_dir: &Path,
) -> Result<String, String> {
    sync_foundry_blessed_browser_chips_cas(foundry_dir, chips_dir, None)
}

pub fn sync_foundry_blessed_browser_chips_cas(
    foundry_dir: &Path,
    chips_dir: &Path,
    expected_prior_digests: Option<&BTreeMap<String, Option<String>>>,
) -> Result<String, String> {
    let ops_root = foundry_dir.join("operators");
    if !ops_root.is_dir() {
        return Err(format!(
            "FOUNDRY_OPERATORS_DIR_NOT_FOUND: {}",
            ops_root.display()
        ));
    }
    fs::create_dir_all(chips_dir)
        .map_err(|e| format!("CHIPS_DIR_MKDIR_FAILED {}: {e}", chips_dir.display()))?;

    let mut synced = Vec::new();
    let mut skipped = Vec::new();
    for spec in BROWSER_CARTRIDGES {
        let rel_dir = ops_root.join(spec.wire).join("releases");
        let blessed_path = rel_dir.join(format!("{}.blessed.nnbin", spec.wire));
        if !blessed_path.is_file() {
            skipped.push(escape_json_str(spec.wire));
            continue;
        }
        let eval_receipt_path = rel_dir.join("receipt_evaluator.json");
        if !eval_receipt_path.is_file() {
            return Err(format!(
                "UNBLESSED_CARTRIDGE_REFUSED ({}): missing receipt_evaluator.json",
                spec.wire
            ));
        }
        let txt = fs::read_to_string(&eval_receipt_path).map_err(|e| {
            format!(
                "EVALUATOR_RECEIPT_READ_FAILED {}: {e}",
                eval_receipt_path.display()
            )
        })?;
        let val = parse_json(&txt)
            .map_err(|_| format!("EVALUATOR_RECEIPT_INVALID: {}", eval_receipt_path.display()))?;
        authorize_browser_evaluator_receipt(spec, val.field_bool("allowed"))?;

        let bytes = fs::read(&blessed_path)
            .map_err(|e| format!("BLESSED_CHIP_READ_FAILED {}: {e}", blessed_path.display()))?;
        let model = validate_browser_cartridge_bytes(spec, &bytes)?;

        let dest = chips_dir.join(format!("{}.nnbin", spec.wire));
        if let Some(expected_map) = expected_prior_digests {
            if let Some(expected_opt) = expected_map.get(spec.wire) {
                let actual_opt = fs::read(&dest).ok().map(|b| sha256_hex(&b));
                if &actual_opt != expected_opt {
                    return Err(format!(
                        "CHIP_CAS_MISMATCH ({}): expected {:?}, found {:?}",
                        spec.wire, expected_opt, actual_opt
                    ));
                }
            }
        }
        let tmp = chips_dir.join(format!(".{}.{}.nnbin.tmp", spec.wire, std::process::id()));
        let mut f = OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .open(&tmp)
            .map_err(|e| format!("CHIP_STAGE_WRITE_FAILED {}: {e}", tmp.display()))?;
        let write_res = f.write_all(&bytes).and_then(|_| f.sync_all());
        drop(f);
        if let Err(err) = write_res.and_then(|_| fs::rename(&tmp, &dest)) {
            let detail = match fs::remove_file(&tmp) {
                Ok(()) => format!("CHIP_ATOMIC_INSTALL_FAILED {}: {err}", dest.display()),
                Err(ce) => format!("CHIP_ATOMIC_INSTALL_FAILED {}: {err}; cleanup: {ce}", dest.display()),
            };
            return Err(detail);
        }
        let cal_receipt_path = rel_dir.join("receipt_calibrator.json");
        let sidecar_src = rel_dir.join(format!("{}.calib.json", spec.wire));
        let calib_json_opt = if sidecar_src.is_file() {
            fs::read_to_string(&sidecar_src).ok()
        } else if cal_receipt_path.is_file() {
            fs::read_to_string(&cal_receipt_path)
                .ok()
                .and_then(|t| parse_json(&t).ok())
                .and_then(|cv| {
                    let temp = cv.field_f64("temperature")?;
                    let ece = cv.field_f64("ece_after").unwrap_or(0.0);
                    Some(format!(
                        "{{\"schema\":\"nnanything.nn-browser.chip-calibration.v1\",\"operatorId\":{},\"candidateDigest\":{},\"temperature\":{temp:.6},\"eceAfter\":{ece:.6}}}\n",
                        escape_json_str(spec.wire),
                        escape_json_str(&model.digest),
                    ))
                })
        } else {
            None
        };
        if let Some(calib_payload) = calib_json_opt {
            let cal_dest = chips_dir.join(format!("{}.calib.json", spec.wire));
            let cal_tmp = chips_dir.join(format!(".{}.{}.calib.tmp", spec.wire, std::process::id()));
            fs::write(&cal_tmp, calib_payload.as_bytes())
                .and_then(|_| fs::rename(&cal_tmp, &cal_dest))
                .map_err(|e| format!("CHIP_CALIB_INSTALL_FAILED {}: {e}", cal_dest.display()))?;
        }
        synced.push(format!(
            "{{\"operatorId\":{},\"dest\":{},\"bytes\":{},\"encoderVersion\":{},\"digest\":{}}}",
            escape_json_str(spec.wire),
            escape_json_str(&dest.to_string_lossy()),
            bytes.len(),
            escape_json_str(&model.encoder_version),
            escape_json_str(&model.digest),
        ));
    }

    Ok(format!(
        "{{\"schema\":\"nnanything.nn-browser.foundry-sync-chips.v1\",\"ok\":true,\"foundryDir\":{},\"chipsDir\":{},\"syncedCount\":{},\"synced\":[{}],\"missingBlessed\":[{}]}}",
        escape_json_str(&foundry_dir.to_string_lossy()),
        escape_json_str(&chips_dir.to_string_lossy()),
        synced.len(),
        synced.join(","),
        skipped.join(","),
    ))
}

// ---------------- Sanitized SHA-256 Snapshot & Partial-Episode Harvester ----------------

fn now_epoch_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn utc_date_ymd(epoch_secs: u64) -> String {
    let z = (epoch_secs / 86_400) as i64 + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };
    format!("{year:04}-{m:02}-{d:02}")
}

fn write_sha256_blob_immutable(blobs_dir: &Path, raw: &[u8]) -> Result<(String, bool), String> {
    fs::create_dir_all(blobs_dir)
        .map_err(|e| format!("FOUNDRY_BLOBS_MKDIR_FAILED {}: {e}", blobs_dir.display()))?;
    let sha64 = sha256_hex(raw);
    let dest = blobs_dir.join(format!("{sha64}.json"));
    if dest.is_file() {
        return Ok((sha64, false));
    }
    let tmp = blobs_dir.join(format!(
        ".{sha64}.{}.{}.tmp",
        std::process::id(),
        now_epoch_secs()
    ));
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&tmp)
        .map_err(|e| format!("FOUNDRY_BLOB_TMP_FAILED {}: {e}", tmp.display()))?;
    let write_res = file.write_all(raw);
    drop(file);
    if let Err(err) = write_res.and_then(|_| fs::rename(&tmp, &dest)) {
        let cleanup_res = fs::remove_file(&tmp);
        if dest.is_file() {
            cleanup_res.map_err(|ce| format!("FOUNDRY_BLOB_TMP_CLEANUP_FAILED {}: {ce}", tmp.display()))?;
            return Ok((sha64, false));
        }
        let detail = match cleanup_res {
            Ok(()) => format!("FOUNDRY_BLOB_PUBLISH_FAILED {}: {err}", dest.display()),
            Err(ce) => format!("FOUNDRY_BLOB_PUBLISH_FAILED {}: {err}; cleanup: {ce}", dest.display()),
        };
        return Err(detail);
    }
    Ok((sha64, true))
}

fn existing_shard_ids(daily_dir: &Path) -> BTreeSet<String> {
    let mut ids = BTreeSet::new();
    let Ok(entries) = fs::read_dir(daily_dir) else {
        return ids;
    };
    for entry in entries.flatten() {
        let p = entry.path();
        if p.extension().and_then(|e| e.to_str()) != Some("jsonl") {
            continue;
        }
        let Ok(txt) = fs::read_to_string(&p) else {
            continue;
        };
        for line in txt.lines() {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            if let Ok(v) = parse_json(trimmed) {
                if let Some(id) = v.field_str("id") {
                    ids.insert(id.to_string());
                }
            }
        }
    }
    ids
}

#[derive(Default)]
pub struct BrowserHarvestSummary {
    pub episodes_scanned: usize,
    pub positive_steps_written: usize,
    pub hard_negatives_written: usize,
    pub recovery_witness_steps_written: usize,
    pub teacher_escalated_steps_written: usize,
    pub risk_tainted_rejected: usize,
    pub non_competing_or_neutral_skipped: usize,
    pub duplicates_skipped: usize,
    pub new_blobs_frozen: usize,
    pub by_operator: BTreeMap<&'static str, usize>,
}

impl BrowserHarvestSummary {
    pub fn to_json(&self, foundry_dir: &Path) -> String {
        let by_op = self
            .by_operator
            .iter()
            .map(|(k, v)| format!("{}:{v}", escape_json_str(k)))
            .collect::<Vec<_>>()
            .join(",");
        format!(
            "{{\"schema\":\"nnanything.nn-browser.foundry-harvest.v1\",\"ok\":true,\"foundryDir\":{},\"episodesScanned\":{},\"positiveStepsWritten\":{},\"hardNegativesWritten\":{},\"recoveryWitnessStepsWritten\":{},\"teacherEscalatedStepsWritten\":{},\"riskTaintedRejected\":{},\"nonCompetingOrNeutralSkipped\":{},\"duplicatesSkipped\":{},\"newBlobsFrozen\":{},\"byOperator\":{{{by_op}}}}}",
            escape_json_str(&foundry_dir.to_string_lossy()),
            self.episodes_scanned,
            self.positive_steps_written,
            self.hard_negatives_written,
            self.recovery_witness_steps_written,
            self.teacher_escalated_steps_written,
            self.risk_tainted_rejected,
            self.non_competing_or_neutral_skipped,
            self.duplicates_skipped,
            self.new_blobs_frozen,
        )
    }
}

/// Harvests step-level decision tuples from `nn_browser_state.sqlite3` under Dual-Gate
/// `StepCausalWitness ^ ZeroRiskSurvival`:
/// - Rescues progressing steps from `PausedHuman` / partial episodes (`progressed == 1`,
///   `sub_progress_reason IS NOT NULL`, or `MOUSE_CLICK_AT` focus acquisition causally chained
///   into a `KEY_TYPE_TEXT` step with `progressed == 1` on the same element).
/// - Hard-rejects any episode with CAPTCHA / risk barriers (`ZeroRiskSurvival`).
/// - Scrubs all input `current_value` strings and `vault://` payloads from `blobs/<sha256>.json`.
pub fn harvest_browser_episodes_to_foundry(
    db: &BrowserDb,
    foundry_dir: &Path,
    only_run_id: Option<&str>,
    limit: usize,
) -> Result<BrowserHarvestSummary, String> {
    let blobs_dir = foundry_dir.join("blobs");
    let ops_dir = foundry_dir.join("operators");
    fs::create_dir_all(&blobs_dir)
        .map_err(|e| format!("FOUNDRY_MKDIR_FAILED {}: {e}", blobs_dir.display()))?;
    fs::create_dir_all(&ops_dir)
        .map_err(|e| format!("FOUNDRY_MKDIR_FAILED {}: {e}", ops_dir.display()))?;

    let ep_rows = if let Some(rid) = only_run_id {
        db.query(
            "SELECT run_id, source_family, goal_kind, status, stop_reason, observation_complete, created_at_ms, max_steps
             FROM episodes WHERE run_id = ?1 AND goal_kind <> 'curriculum_anchor'",
            &[SqlParam::Text(rid.to_string())],
        )?
    } else {
        db.query(
            "SELECT run_id, source_family, goal_kind, status, stop_reason, observation_complete, created_at_ms, max_steps
             FROM episodes WHERE goal_kind <> 'curriculum_anchor'
             ORDER BY created_at_ms DESC LIMIT ?1",
            &[SqlParam::Int(limit.max(1) as i64)],
        )?
    };

    let mut summary = BrowserHarvestSummary {
        episodes_scanned: ep_rows.len(),
        ..Default::default()
    };
    let mut seen_ids_by_op: BTreeMap<BrowserChipId, BTreeSet<String>> = BTreeMap::new();

    for ep in ep_rows {
        let run_id = ep[0].as_str().to_string();
        let source_family = ep[1].as_str().to_string();
        let goal_kind = ep[2].as_str().to_string();
        let ep_status = ep[3].as_str().to_string();
        let stop_reason = ep[4].as_str().to_string();
        let ep_obs_complete = ep[5].as_i64() != 0;
        let created_ms = ep[6].as_i64().max(0) as u64;
        let max_steps = ep[7].as_i64().max(1);

        let risk_frames = db.query_i64(
            "SELECT COUNT(*) FROM viewport_frames WHERE run_id = ?1 AND has_captcha_barrier = 1",
            &[SqlParam::Text(run_id.clone())],
        )?;
        let risk_receipts = db.query_i64(
            "SELECT COUNT(*) FROM receipts WHERE run_id = ?1 AND (actuation_status = 'refused_risk' OR refusal_code = 'RISK_CONTROL_DETECTED')",
            &[SqlParam::Text(run_id.clone())],
        )?;
        let zero_risk_survival = !stop_reason.contains("RISK_CONTROL")
            && risk_frames == 0
            && risk_receipts == 0;
        if !zero_risk_survival {
            let disp = decide_step_harvest(true, false, false, false, false)?;
            if disp == StepHarvestDisposition::RejectRiskTainted {
                summary.risk_tainted_rejected += 1;
            }
            continue;
        }

        let step_rows = db.query(
            "SELECT d.decision_id, d.step_idx, d.frame_id, d.chosen_idx, d.chosen_op, d.chosen_elem_key,
                    d.candidates_json, COALESCE(f.unassessed_blocking_gap, 0),
                    COALESCE(r.actuation_status, ''), COALESCE(r.no_effect, 1),
                    COALESCE(p.progressed, 0), COALESCE(p.sub_progress_reason, ''),
                    COALESCE(f.vw, 1280.0), COALESCE(f.vh, 800.0), COALESCE(f.stack_depth, 1),
                    COALESCE(f.surface_layer_kind, 'root_page'), COALESCE(f.has_blocking_modal, 0),
                    COALESCE(r.focus_acquired, 0), COALESCE(f.scroll_y, 0.0), COALESCE(f.max_scroll_y, 0.0),
                    COALESCE(f.visual_loading, 0), COALESCE(f.inflight_mutations, 0), COALESCE(f.unassessed_count, 0),
                    COALESCE(d.bound_model_digest, ''),
                    CASE WHEN rw.frame_id IS NOT NULL THEN 1 ELSE 0 END
             FROM decision_steps d
             LEFT JOIN viewport_frames f ON f.frame_id = d.frame_id AND f.run_id = d.run_id
             LEFT JOIN decision_progress p ON p.decision_id = d.decision_id
             LEFT JOIN receipts r ON r.receipt_id = p.receipt_id AND r.run_id = d.run_id
             LEFT JOIN recovery_witnesses rw ON rw.frame_id = d.frame_id
             WHERE d.run_id = ?1 AND d.is_anchor = 0
             ORDER BY d.step_idx ASC, d.decision_id ASC",
            &[SqlParam::Text(run_id.clone())],
        )?;

        let typed_progressed_elems: BTreeSet<String> = step_rows
            .iter()
            .filter(|r| {
                r[4].as_str() == "KEY_TYPE_TEXT"
                    && !r[5].as_str().is_empty()
                    && (r[10].as_i64() != 0 || !r[11].as_str().is_empty())
            })
            .map(|r| r[5].as_str().to_string())
            .collect();

        for sr in &step_rows {
            let decision_id = sr[0].as_i64();
            let step_idx = sr[1].as_i64();
            let frame_id = sr[2].as_i64();
            let chosen_idx = sr[3].as_i64() as usize;
            let chosen_op_str = sr[4].as_str();
            let chosen_elem = sr[5].as_str();
            let cands_raw = sr[6].as_str();
            let blocking_gap = sr[7].as_i64() != 0;
            let act_status = sr[8].as_str();
            let no_effect = sr[9].as_i64() != 0;
            let progressed = sr[10].as_i64() != 0;
            let sub_progress = sr[11].as_str();
            let vw = sr[12].as_f64();
            let vh = sr[13].as_f64();
            let stack_depth = sr[14].as_i64();
            let layer_kind = sr[15].as_str();
            let has_modal = sr[16].as_i64() != 0;
            let focus_acquired = sr[17].as_i64() != 0;
            let scroll_y = sr[18].as_f64();
            let max_scroll_y = sr[19].as_f64();
            let vis_load = sr[20].as_i64() != 0;
            let inflight = sr[21].as_i64();
            let unassessed_cnt = sr[22].as_i64();
            let bound_digest = sr[23].as_str();
            let has_recovery_witness = sr[24].as_i64() != 0;
            let teacher_accepted = bound_digest.starts_with("teacher_ok:");
            let teacher_escalated = teacher_accepted || bound_digest.starts_with("teacher_fb:");

            if BrowserOp::from_str(chosen_op_str).is_some_and(|op| op.is_terminal()) {
                continue;
            }
            let Ok((ops, gates, _)) =
                crate::browser_flywheel::deserialize_candidates_json(cands_raw)
            else {
                continue;
            };
            let legal_count = gates.iter().filter(|g| **g).count();
            let chosen_legal = gates.get(chosen_idx).copied().unwrap_or(false);
            let obs_clean = ep_obs_complete && !blocking_gap;
            let legal_competing = chosen_legal && legal_count >= 2;
            let executed_with_effect = act_status == "executed" && !no_effect;
            let focus_chain_progressed = chosen_op_str == "MOUSE_CLICK_AT"
                && focus_acquired
                && !chosen_elem.is_empty()
                && typed_progressed_elems.contains(chosen_elem);
            let step_causal_progress =
                progressed || !sub_progress.is_empty() || focus_chain_progressed;

            let disposition = decide_step_harvest(
                obs_clean,
                zero_risk_survival,
                legal_competing,
                executed_with_effect,
                step_causal_progress,
            )?;
            let is_positive = match disposition {
                StepHarvestDisposition::RejectRiskTainted => {
                    summary.risk_tainted_rejected += 1;
                    continue;
                }
                StepHarvestDisposition::RejectIncompleteObs
                | StepHarvestDisposition::SkipNonCompeting
                | StepHarvestDisposition::SkipNeutralStep => {
                    summary.non_competing_or_neutral_skipped += 1;
                    continue;
                }
                StepHarvestDisposition::AdmitPositiveCausalStep => true,
                StepHarvestDisposition::AdmitHardNegativeNoEffect => false,
            };

            let elem_rows = db.query(
                "SELECT elem_key, container_elem_key, container_match_state, tag, role, input_type,
                        surface_kind, exposure_state, enabled, editable, focused, in_modal,
                        clipped_x, clipped_y, clipped_w, clipped_h, aria_expanded, scrollable_axes,
                        LENGTH(current_value) > 0, goal_match_score, visible_label
                 FROM viewport_elements WHERE frame_id = ?1 ORDER BY elem_row_id ASC",
                &[SqlParam::Int(frame_id)],
            )?;

            let mut legal_editable = 0usize;
            let mut legal_containers: BTreeSet<String> = BTreeSet::new();
            let mut legal_ops: BTreeSet<&str> = BTreeSet::new();
            for ((op_s, ek), &g_ok) in ops.iter().zip(gates.iter()) {
                if !g_ok {
                    continue;
                }
                legal_ops.insert(op_s.as_str());
                if op_s == "MOUSE_CLICK_AT" {
                    if let Some(er) = elem_rows.iter().find(|r| r[0].as_str() == ek) {
                        let is_slot_like = er[9].as_i64() != 0
                            || matches!(
                                er[4].as_str(),
                                "textbox" | "searchbox" | "checkbox" | "switch" | "tab" | "option" | "menuitem"
                            );
                        if is_slot_like {
                            legal_editable += 1;
                        } else if !er[1].as_str().is_empty() {
                            legal_containers.insert(er[1].as_str().to_string());
                        }
                    }
                }
            }
            let chip_id = decide_browser_chip_route(
                legal_editable >= 2,
                legal_containers.len() >= 2,
                legal_ops.len() >= 2,
            )?;
            let spec = lookup_cartridge_spec(chip_id)?;

            let daily_dir = ops_dir.join(spec.wire).join("02_daily_shards");
            fs::create_dir_all(&daily_dir).map_err(|e| {
                format!("DAILY_SHARDS_MKDIR_FAILED {}: {e}", daily_dir.display())
            })?;
            let seen = seen_ids_by_op
                .entry(chip_id)
                .or_insert_with(|| existing_shard_ids(&daily_dir));
            let shard_id = format!("{}-live-{run_id}-d{decision_id}", spec.wire);
            if seen.contains(&shard_id) {
                summary.duplicates_skipped += 1;
                continue;
            }

            let sanitized_elems: Vec<String> = elem_rows
                .iter()
                .map(|er| {
                    let aria_exp = match er[16] {
                        SqlParam::Int(1) => "true",
                        SqlParam::Int(0) => "false",
                        _ => "null",
                    };
                    let raw_lbl = er[20].as_str();
                    let cue_up = er[5].as_str() == "file"
                        || has_word_cue(raw_lbl, &["attach", "upload", "file", "csv"]);
                    let cue_ex = has_word_cue(raw_lbl, &["export", "download", "save", "copy"]);
                    let cue_cl = has_word_cue(
                        raw_lbl,
                        &["check-in", "checkin", "claim", "like", "follow", "collect"],
                    );
                    let cue_ca =
                        has_word_cue(raw_lbl, &["cancel", "reset", "skip", "sponsor", "donate"]);
                    format!(
                        "{{\"elemKey\":{},\"containerKey\":{},\"containerState\":{},\"tag\":{},\"role\":{},\"inputType\":{},\"surfaceKind\":{},\"exposure\":{},\"enabled\":{},\"editable\":{},\"focused\":{},\"inModal\":{},\"box\":[{:.2},{:.2},{:.2},{:.2}],\"ariaExpanded\":{aria_exp},\"scrollableAxes\":{},\"hasValue\":{},\"goalMatch\":{:.4},\"cueUpload\":{cue_up},\"cueExport\":{cue_ex},\"cueClaim\":{cue_cl},\"cueCancel\":{cue_ca}}}",
                        escape_json_str(er[0].as_str()),
                        escape_json_str(er[1].as_str()),
                        escape_json_str(er[2].as_str()),
                        escape_json_str(er[3].as_str()),
                        escape_json_str(er[4].as_str()),
                        escape_json_str(er[5].as_str()),
                        escape_json_str(er[6].as_str()),
                        escape_json_str(er[7].as_str()),
                        er[8].as_i64() != 0,
                        er[9].as_i64() != 0,
                        er[10].as_i64() != 0,
                        er[11].as_i64() != 0,
                        er[12].as_f64(),
                        er[13].as_f64(),
                        er[14].as_f64(),
                        er[15].as_f64(),
                        escape_json_str(er[17].as_str()),
                        er[18].as_i64() != 0,
                        er[19].as_f64(),
                    )
                })
                .collect();
            let blob_json = format!(
                "{{\"schema\":\"nnanything.nn-browser.sanitized-viewport-blob.v1\",\"vw\":{vw:.1},\"vh\":{vh:.1},\"scrollY\":{scroll_y:.2},\"maxScrollY\":{max_scroll_y:.2},\"stackDepth\":{stack_depth},\"surfaceLayerKind\":{},\"hasBlockingModal\":{has_modal},\"visualLoading\":{vis_load},\"inflightMutations\":{inflight},\"unassessedCount\":{unassessed_cnt},\"unassessedBlockingGap\":{blocking_gap},\"elements\":[{}]}}\n",
                escape_json_str(layer_kind),
                sanitized_elems.join(","),
            );
            let (blob_sha64, created) =
                write_sha256_blob_immutable(&blobs_dir, blob_json.as_bytes())?;
            if created {
                summary.new_blobs_frozen += 1;
            }

            let legal_cands_json: Vec<String> = ops
                .iter()
                .zip(gates.iter())
                .enumerate()
                .filter(|(_, (_, &g_ok))| g_ok)
                .map(|(idx, ((op_s, ek), _))| {
                    let role_str = if idx == chosen_idx {
                        if is_positive {
                            "witnessed_positive"
                        } else {
                            "witnessed_hard_negative"
                        }
                    } else {
                        "competing_legal"
                    };
                    format!(
                        "{{\"idx\":{idx},\"op\":{},\"elemKey\":{},\"supervision\":{}}}",
                        escape_json_str(op_s),
                        escape_json_str(ek),
                        escape_json_str(role_str),
                    )
                })
                .collect();

            let day_secs = if created_ms > 0 {
                created_ms / 1000
            } else {
                now_epoch_secs()
            };
            let shard_file = daily_dir.join(format!("{}-live.jsonl", utc_date_ymd(day_secs)));
            let supervision_kind = if is_positive {
                "step_causal_positive"
            } else {
                "step_no_effect_hard_negative"
            };
            let line = format!(
                "{{\"schema\":\"nnanything.nn-browser.live-daily-shard.v1\",\"id\":{},\"op_id\":{},\"run_id\":{},\"decision_id\":{decision_id},\"step_idx\":{step_idx},\"max_steps\":{max_steps},\"episode_status\":{},\"goal_kind\":{},\"partition_family\":{},\"evidence_anchor_sha\":{},\"supervision_kind\":{},\"has_recovery_witness\":{has_recovery_witness},\"teacher_escalated\":{teacher_escalated},\"teacher_accepted\":{teacher_accepted},\"chosen_op\":{},\"chosen_elem_key\":{},\"legal_count\":{legal_count},\"legal_candidates\":[{}]}}\n",
                escape_json_str(&shard_id),
                escape_json_str(spec.wire),
                escape_json_str(&run_id),
                escape_json_str(&ep_status),
                escape_json_str(&goal_kind),
                escape_json_str(&source_family),
                escape_json_str(&blob_sha64),
                escape_json_str(supervision_kind),
                escape_json_str(chosen_op_str),
                escape_json_str(chosen_elem),
                legal_cands_json.join(","),
            );
            let mut f = OpenOptions::new()
                .create(true)
                .append(true)
                .open(&shard_file)
                .map_err(|e| format!("DAILY_SHARD_APPEND_FAILED {}: {e}", shard_file.display()))?;
            f.write_all(line.as_bytes())
                .map_err(|e| format!("DAILY_SHARD_WRITE_FAILED {}: {e}", shard_file.display()))?;

            seen.insert(shard_id);
            if is_positive {
                summary.positive_steps_written += 1;
            } else {
                summary.hard_negatives_written += 1;
            }
            if has_recovery_witness {
                summary.recovery_witness_steps_written += 1;
            }
            if teacher_escalated {
                summary.teacher_escalated_steps_written += 1;
            }
            *summary.by_operator.entry(spec.wire).or_insert(0) += 1;
        }
    }

    Ok(summary)
}

/// Runs `rounds` deterministic pseudo-random Fisher-Yates permutations of `candidates`
/// and verifies 100% score parity (`<= 1e-12`) and 100% Top-1 winner invariance under `chip`.
pub fn check_chip_permutation_invariance(
    chip_model: &Model,
    chip_id: BrowserChipId,
    ctx: &DecisionContext,
    candidates: &[ActionCandidate],
    rounds: usize,
) -> Result<(usize, f64, String), String> {
    let (base_goal, base_vecs) = project_browser_boundary(chip_id, ctx, candidates);
    let mut base_scores: Vec<(String, f64)> = Vec::new();
    let base_slots = candidates
        .iter()
        .zip(base_vecs.iter())
        .map(|(c, v)| c.gate_allowed.then_some(v));
    let base_win_idx =
        policy::rank64_film(chip_model, &base_goal, base_slots, |_, _| {})
            .map_err(str::to_string)?;
    for (idx, (c, v)) in candidates.iter().zip(base_vecs.iter()).enumerate() {
        if c.gate_allowed {
            let sc = film::forward_raw(chip_model, v, &base_goal)?;
            base_scores.push((format!("{}:{}:{}", idx, c.op.as_str(), c.target_elem_key), sc));
        }
    }
    let base_winner_key = format!(
        "{}:{}",
        candidates[base_win_idx].op.as_str(),
        candidates[base_win_idx].target_elem_key
    );

    let mut state: u64 = 0x2027_0101_b5f0_u64;
    let mut max_diff = 0.0f64;
    let mut passed_rounds = 0usize;
    let tagged: Vec<(usize, ActionCandidate)> =
        candidates.iter().cloned().enumerate().collect();

    for _ in 0..rounds {
        let mut perm = tagged.clone();
        for i in (1..perm.len()).rev() {
            state = state
                .wrapping_mul(6364136223846793005)
                .wrapping_add(1442695040888963407);
            let j = ((state >> 33) as usize) % (i + 1);
            perm.swap(i, j);
        }
        let shuf_cands: Vec<ActionCandidate> = perm.iter().map(|(_, c)| c.clone()).collect();
        let (p_goal, p_vecs) = project_browser_boundary(chip_id, ctx, &shuf_cands);
        let p_slots = shuf_cands
            .iter()
            .zip(p_vecs.iter())
            .map(|(c, v)| c.gate_allowed.then_some(v));
        let p_win_idx = policy::rank64_film(chip_model, &p_goal, p_slots, |_, _| {})
            .map_err(str::to_string)?;
        let p_winner_key = format!(
            "{}:{}",
            shuf_cands[p_win_idx].op.as_str(),
            shuf_cands[p_win_idx].target_elem_key
        );

        let mut round_ok = p_winner_key == base_winner_key;
        for ((orig_idx, orig_c), pv) in perm.iter().zip(p_vecs.iter()) {
            if orig_c.gate_allowed {
                let sc = film::forward_raw(chip_model, pv, &p_goal)?;
                let key = format!("{}:{}:{}", orig_idx, orig_c.op.as_str(), orig_c.target_elem_key);
                if let Some((_, b_sc)) = base_scores.iter().find(|(k, _)| k == &key) {
                    let diff = (sc - *b_sc).abs();
                    if diff > max_diff {
                        max_diff = diff;
                    }
                    if diff > 1e-12 {
                        round_ok = false;
                    }
                }
            }
        }
        if round_ok {
            passed_rounds += 1;
        }
    }
    Ok((passed_rounds, max_diff, base_winner_key))
}

fn synthetic_frame() -> crate::browser_features::FrameSnapshot {
    crate::browser_features::FrameSnapshot {
        doc_epoch: 1,
        frame_rev: 1,
        vw: 1280.0,
        vh: 800.0,
        scroll_x: 0.0,
        scroll_y: 120.0,
        max_scroll_y: 2200.0,
        stack_depth: 1,
        surface_layer_kind: "root_page".to_string(),
        anchor_scroll_y: 0.0,
        scoped_auth_allowed: true,
        active_elem_key: String::new(),
        active_editable: false,
        has_blocking_modal: false,
        has_auth_barrier: false,
        has_captcha_barrier: false,
        has_payment_barrier: false,
        visual_loading: false,
        inflight_mutations: 0,
        unassessed_count: 0,
        unassessed_blocking_gap: false,
        unassessed_json: "[]".to_string(),
    }
}

fn synthetic_elem(
    key: &str,
    tag: &str,
    role: &str,
    input_type: &str,
    surface: &str,
    editable: bool,
    x: f64,
    y: f64,
    w: f64,
    h: f64,
    label: &str,
    goal_match: f64,
) -> ElementSnapshot {
    ElementSnapshot {
        elem_key: key.to_string(),
        container_elem_key: String::new(),
        container_match_state: "none".to_string(),
        tag: tag.to_string(),
        role: role.to_string(),
        input_type: input_type.to_string(),
        surface_kind: surface.to_string(),
        exposure_state: "exposed".to_string(),
        enabled: true,
        editable,
        focused: false,
        in_modal: false,
        clipped_x: x,
        clipped_y: y,
        clipped_w: w,
        clipped_h: h,
        hit_x: x + w * 0.5,
        hit_y: y + h * 0.5,
        effective_opacity: 1.0,
        visible_label: label.to_string(),
        aria_expanded: None,
        aria_controls: String::new(),
        reveal_hint: false,
        scrollable_axes: "none".to_string(),
        current_value: String::new(),
        target_slot_name: String::new(),
        goal_match_score: goal_match,
        item_key: String::new(),
        item_fields_json: "{}".to_string(),
    }
}

fn build_chip_probe_pair(id: BrowserChipId) -> (DecisionContext, DecisionContext) {
    use crate::browser_features::{LedgerCondition, LifecycleContext};
    use std::collections::{HashMap, HashSet};

    match id {
        BrowserChipId::SlotBind => {
            let e_search = synthetic_elem("hdr_search", "input", "searchbox", "search", "input", true, 40.0, 24.0, 260.0, 36.0, "Search", 0.30);
            let mut e_email = synthetic_elem("main_email", "input", "textbox", "email", "input", true, 440.0, 220.0, 320.0, 42.0, "Account", 0.30);
            e_email.container_elem_key = "auth_box".to_string();
            let mut e_pwd = synthetic_elem("main_pwd", "input", "textbox", "password", "input", true, 440.0, 280.0, 320.0, 42.0, "Secret", 0.30);
            e_pwd.container_elem_key = "auth_box".to_string();
            let mut e_btn = synthetic_elem("auth_submit", "button", "button", "", "control", false, 440.0, 340.0, 320.0, 44.0, "Continue", 0.20);
            e_btn.container_elem_key = "auth_box".to_string();
            let e_footer = synthetic_elem("ftr_email", "input", "textbox", "email", "input", true, 440.0, 720.0, 280.0, 36.0, "Newsletter", 0.20);

            let mut ctx_a = DecisionContext {
                step_idx: 0,
                max_steps: 24,
                refusal_count: 0,
                consecutive_waits: 0,
                stop_before_pay: true,
                allow_nav_back: false,
                submit_on_enter: false,
                frame: synthetic_frame(),
                elements: vec![e_search, e_email, e_pwd, e_btn, e_footer],
                ledger: vec![LedgerCondition {
                    cond_id: "slot_1".to_string(),
                    cond_kind: "fill_slot".to_string(),
                    slot_name: "account_field".to_string(),
                    expected_value: "vault://probe/value".to_string(),
                    target_count: 1,
                    current_count: 0,
                    required: true,
                    status: "pending".to_string(),
                    evidence: String::new(),
                }],
                collected_item_keys: HashSet::new(),
                history_by_elem: HashMap::new(),
                global_no_effect_ops: HashSet::new(),
                cruise: None,
                lifecycle: Some(LifecycleContext {
                    active_slot_role: Some(SlotRole::Principal),
                    ..Default::default()
                }),
            };
            let mut ctx_b = ctx_a.clone();
            ctx_b.lifecycle = Some(LifecycleContext {
                active_slot_role: Some(SlotRole::SecretVaultRef),
                ..Default::default()
            });
            ctx_a.step_idx = 0;
            (ctx_a, ctx_b)
        }
        BrowserChipId::TriggerActuate => {
            let b_cancel = synthetic_elem("btn_cancel", "button", "button", "", "control", false, 360.0, 420.0, 110.0, 38.0, "Cancel", 0.55);
            let b_upload = synthetic_elem("btn_upload", "button", "button", "", "control", false, 500.0, 340.0, 160.0, 42.0, "Upload CSV", 0.62);
            let b_export = synthetic_elem("btn_export", "button", "button", "", "control", false, 690.0, 340.0, 160.0, 42.0, "Download Export", 0.62);
            let mut frame = synthetic_frame();
            frame.max_scroll_y = 0.0;
            frame.scroll_y = 0.0;
            let ctx_a = DecisionContext {
                step_idx: 2,
                max_steps: 24,
                refusal_count: 0,
                consecutive_waits: 0,
                stop_before_pay: true,
                allow_nav_back: false,
                submit_on_enter: false,
                frame,
                elements: vec![b_cancel, b_upload, b_export],
                ledger: vec![LedgerCondition {
                    cond_id: "act_1".to_string(),
                    cond_kind: "click_target".to_string(),
                    slot_name: String::new(),
                    expected_value: String::new(),
                    target_count: 1,
                    current_count: 0,
                    required: true,
                    status: "pending".to_string(),
                    evidence: String::new(),
                }],
                collected_item_keys: HashSet::new(),
                history_by_elem: HashMap::new(),
                global_no_effect_ops: HashSet::new(),
                cruise: None,
                lifecycle: Some(LifecycleContext {
                    active_click_attachment: true,
                    ..Default::default()
                }),
            };
            let mut ctx_b = ctx_a.clone();
            ctx_b.lifecycle = Some(LifecycleContext {
                active_click_artifact: true,
                ..Default::default()
            });
            (ctx_a, ctx_b)
        }
        BrowserChipId::CardDisambig => {
            let mut c1_btn = synthetic_elem("c1_open", "button", "button", "", "control", false, 120.0, 140.0, 160.0, 40.0, "Open Post", 0.72);
            c1_btn.container_elem_key = "card_compact".to_string();
            c1_btn.container_match_state = "confirmed".to_string();
            let mut c1_item = synthetic_elem("c1_body", "article", "article", "", "item", false, 100.0, 110.0, 220.0, 90.0, "Note", 0.72);
            c1_item.container_elem_key = "card_compact".to_string();
            c1_item.item_key = "card:1".to_string();

            let mut c2_btn = synthetic_elem("c2_open", "button", "button", "", "control", false, 440.0, 240.0, 220.0, 48.0, "Open Post", 0.72);
            c2_btn.container_elem_key = "card_media".to_string();
            c2_btn.container_match_state = "confirmed".to_string();
            let mut c2_media = synthetic_elem("c2_carousel", "div", "region", "", "item", false, 420.0, 160.0, 520.0, 360.0, "Gallery", 0.72);
            c2_media.container_elem_key = "card_media".to_string();
            c2_media.scrollable_axes = "x".to_string();
            c2_media.item_key = "card:2".to_string();

            let mut c3_btn = synthetic_elem("c3_open", "button", "button", "", "control", false, 120.0, 560.0, 160.0, 40.0, "Open Post", 0.65);
            c3_btn.container_elem_key = "card_visited".to_string();
            c3_btn.container_match_state = "confirmed".to_string();
            let mut c3_item = synthetic_elem("c3_body", "article", "article", "", "item", false, 100.0, 520.0, 220.0, 90.0, "Seen", 0.65);
            c3_item.container_elem_key = "card_visited".to_string();
            c3_item.item_key = "card:3".to_string();

            let mut collected = HashSet::new();
            collected.insert("card:3".to_string());
            let mut frame = synthetic_frame();
            frame.max_scroll_y = 0.0;
            frame.scroll_y = 0.0;
            let ctx_a = DecisionContext {
                step_idx: 1,
                max_steps: 24,
                refusal_count: 0,
                consecutive_waits: 0,
                stop_before_pay: true,
                allow_nav_back: false,
                submit_on_enter: false,
                frame,
                elements: vec![c1_btn, c1_item, c2_btn, c2_media, c3_btn, c3_item],
                ledger: vec![LedgerCondition {
                    cond_id: "pick_card".to_string(),
                    cond_kind: "click_target".to_string(),
                    slot_name: String::new(),
                    expected_value: "Open Post".to_string(),
                    target_count: 1,
                    current_count: 0,
                    required: true,
                    status: "pending".to_string(),
                    evidence: String::new(),
                }],
                collected_item_keys: collected,
                history_by_elem: HashMap::new(),
                global_no_effect_ops: HashSet::new(),
                cruise: None,
                lifecycle: Some(LifecycleContext {
                    prefer_media_card: true,
                    ..Default::default()
                }),
            };
            let mut ctx_b = ctx_a.clone();
            ctx_b.lifecycle = Some(LifecycleContext {
                prefer_compact_card: true,
                ..Default::default()
            });
            (ctx_a, ctx_b)
        }
        BrowserChipId::StackAndPhase => {
            let mut row1 = synthetic_elem("item_1", "article", "article", "", "item", false, 80.0, 140.0, 640.0, 90.0, "Result 1", 0.40);
            row1.item_key = "item:1".to_string();
            let btn1 = synthetic_elem("cta_apply", "button", "button", "", "control", false, 780.0, 140.0, 160.0, 44.0, "Apply Filter", 0.82);
            let mut frame = synthetic_frame();
            frame.visual_loading = true;
            frame.inflight_mutations = 1;
            let ctx_a = DecisionContext {
                step_idx: 1,
                max_steps: 24,
                refusal_count: 0,
                consecutive_waits: 0,
                stop_before_pay: true,
                allow_nav_back: false,
                submit_on_enter: false,
                frame,
                elements: vec![row1, btn1],
                ledger: vec![
                    LedgerCondition {
                        cond_id: "ext_1".to_string(),
                        cond_kind: "extract_items".to_string(),
                        slot_name: String::new(),
                        expected_value: String::new(),
                        target_count: 5,
                        current_count: 0,
                        required: true,
                        status: "pending".to_string(),
                        evidence: String::new(),
                    },
                    LedgerCondition {
                        cond_id: "clk_1".to_string(),
                        cond_kind: "click_target".to_string(),
                        slot_name: String::new(),
                        expected_value: "Apply Filter".to_string(),
                        target_count: 1,
                        current_count: 0,
                        required: false,
                        status: "pending".to_string(),
                        evidence: String::new(),
                    },
                ],
                collected_item_keys: HashSet::new(),
                history_by_elem: HashMap::new(),
                global_no_effect_ops: HashSet::new(),
                cruise: None,
                lifecycle: Some(LifecycleContext::default()),
            };
            let mut ctx_b = ctx_a.clone();
            ctx_b.frame.visual_loading = false;
            ctx_b.frame.inflight_mutations = 0;
            ctx_b.ledger[0].current_count = 5;
            ctx_b.ledger[0].status = "satisfied".to_string();
            ctx_b.ledger[1].required = true;
            (ctx_a, ctx_b)
        }
    }
}

pub fn run_all_chips_permutation_check(chips_dir: &Path, rounds: usize) -> Result<String, String> {
    let bundle = BrowserChipBundle::load_from_dir(chips_dir.to_path_buf(), true)?;
    let eff_rounds = rounds.max(1);
    let mut global_max_diff = 0.0f64;
    let mut all_ok = true;
    let mut rows = Vec::new();

    for spec in BROWSER_CARTRIDGES {
        let Some(loaded) = bundle.get(spec.id) else {
            return Err(format!(
                "CHIP_MISSING_FOR_PERMUTE_CHECK: {} not found in {}",
                spec.wire,
                chips_dir.display()
            ));
        };
        let (ctx_a, ctx_b) = build_chip_probe_pair(spec.id);
        let cands_a = crate::browser_features::enumerate_candidates(&ctx_a);
        let routed = classify_decision_chip(&ctx_a, &cands_a)?;
        if routed != spec.id {
            return Err(format!(
                "CHIP_PROBE_ROUTE_MISMATCH ({}): routed to {:?}",
                spec.wire, routed
            ));
        }
        let (passed, max_diff, winner_a) =
            check_chip_permutation_invariance(&loaded.model, spec.id, &ctx_a, &cands_a, eff_rounds)?;
        if max_diff > global_max_diff {
            global_max_diff = max_diff;
        }
        if passed != eff_rounds || max_diff > 1e-12 {
            all_ok = false;
        }

        let (goal_b, vecs_b) = project_browser_boundary(spec.id, &ctx_b, &cands_a);
        let slots_b = cands_a
            .iter()
            .zip(vecs_b.iter())
            .map(|(c, v)| c.gate_allowed.then_some(v));
        let win_b_idx =
            policy::rank64_film(&loaded.model, &goal_b, slots_b, |_, _| {}).map_err(str::to_string)?;
        let winner_b = format!(
            "{}:{}",
            cands_a[win_b_idx].op.as_str(),
            cands_a[win_b_idx].target_elem_key
        );
        let goal_flipped = winner_a != winner_b;
        if !goal_flipped {
            all_ok = false;
        }
        rows.push(format!(
            "{{\"operatorId\":{},\"legalCount\":{},\"rounds\":{eff_rounds},\"passedRounds\":{passed},\"maxAbsLogitDiff\":{max_diff:.3e},\"winnerGoalA\":{},\"winnerGoalB\":{},\"goalFlipVerified\":{goal_flipped}}}",
            escape_json_str(spec.wire),
            cands_a.iter().filter(|c| c.gate_allowed).count(),
            escape_json_str(&winner_a),
            escape_json_str(&winner_b),
        ));
    }

    if !all_ok {
        return Err(format!(
            "PERMUTE_OR_GOAL_FLIP_FAILED: [{}]",
            rows.join(",")
        ));
    }
    Ok(format!(
        "{{\"schema\":\"nnanything.nn-browser.chips-permute-check.v1\",\"ok\":true,\"chipsDir\":{},\"roundsPerChip\":{eff_rounds},\"checkedChips\":{},\"maxAbsLogitDiff\":{global_max_diff:.3e},\"results\":[{}]}}",
        escape_json_str(&chips_dir.to_string_lossy()),
        BROWSER_CARTRIDGES.len(),
        rows.join(","),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn browser_modular_chip_tables_are_exhaustive_and_unique() {
        assert_eq!(validate_browser_chip_policies(), Ok(()));
        assert_eq!(BROWSER_CARTRIDGES.len(), 4);
        assert_eq!(BROWSER_CHIP_PERMISSIONS.len(), 4);
        assert_eq!(chip_source_kind(true, true).unwrap(), "explicit_chips");
        assert_eq!(chip_source_kind(true, false).unwrap(), "local_chips");
        assert_eq!(chip_source_kind(false, true).unwrap(), "missing_explicit");
        assert_eq!(chip_source_kind(false, false).unwrap(), "embedded_fallback");
    }

    #[test]
    fn parse_chip_calibration_supports_both_schemas() {
        let digest = "a4f45499b10808254eff09cf6ae42c4d8a0f600fa02ffcd259975ac2aab27cf8";
        let v1_camel = format!(
            r#"{{"schema":"nnanything.nn-browser.chip-calibration.v1","operatorId":"op-slot-bind","candidateDigest":"{digest}","temperature":0.041,"eceAfter":0.033}}"#
        );
        let p1 = parse_chip_calibration(&v1_camel, digest);
        assert!(p1.loaded);
        assert!((p1.temperature - 0.041).abs() < 1e-9);
        assert!((p1.ece_after.unwrap() - 0.033).abs() < 1e-9);
        assert_eq!(p1.digest_matches, Some(true));

        let v1_snake = format!(
            r#"{{"schema":"nnanything.browser-operator-cartridge.calib.v1","operator_id":"op-stack-and-phase","format_version":2,"temperature":0.008,"ece_after":0.0,"digest":"{digest}"}}"#
        );
        let p2 = parse_chip_calibration(&v1_snake, digest);
        assert!(p2.loaded);
        assert!((p2.temperature - 0.008).abs() < 1e-9);
        assert!((p2.ece_after.unwrap() - 0.0).abs() < 1e-9);
        assert_eq!(p2.digest_matches, Some(true));

        let p3 = parse_chip_calibration(&v1_snake, "deadbeef");
        assert_eq!(p3.digest_matches, Some(false));
    }

    #[test]
    fn cas_sync_refuses_stale_expected_digest_without_overwrite() {
        let base = std::env::temp_dir().join(format!(
            "nnbrowser-cas-test-{}",
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let foundry = base.join("foundry");
        let chips = base.join("chips");
        let rel = foundry.join("operators/op-slot-bind/releases");
        fs::create_dir_all(&rel).unwrap();
        fs::create_dir_all(&chips).unwrap();

        let mut model = nnbin::create_xavier_model(7, "op-slot-bind", "0.1.0");
        model.format_version = FORMAT_VERSION_V2;
        model.cond_dim = COND_DIM;
        model.head_kind = HEAD_KIND_POLICY;
        model.film_flags = FILM_FLAG_L1 | FILM_FLAG_L2;
        model.encoder_version = BROWSER_MODULAR_FILM_ENCODER_V2.to_string();
        let bytes = nnbin::serialize_nnbin(&model).unwrap();
        fs::write(rel.join("op-slot-bind.blessed.nnbin"), &bytes).unwrap();
        fs::write(rel.join("receipt_evaluator.json"), r#"{"allowed":true}"#).unwrap();

        let stale_expected = BTreeMap::from([("op-slot-bind".to_string(), Some("00".repeat(32)))]);
        let err = sync_foundry_blessed_browser_chips_cas(&foundry, &chips, Some(&stale_expected))
            .unwrap_err();
        assert!(err.contains("CHIP_CAS_MISMATCH"), "unexpected err: {err}");
        assert!(!chips.join("op-slot-bind.nnbin").exists());

        let none_expected = BTreeMap::from([("op-slot-bind".to_string(), None)]);
        sync_foundry_blessed_browser_chips_cas(&foundry, &chips, Some(&none_expected)).unwrap();
        assert!(chips.join("op-slot-bind.nnbin").is_file());
        let expected_sha = sha256_hex(&bytes);
        let bundle = BrowserChipBundle::load_from_dir(chips.clone(), false).unwrap();
        let loaded = bundle.get(BrowserChipId::SlotBind).unwrap();
        assert_eq!(loaded.source, "local_chips");
        assert_eq!(loaded.sha256, expected_sha);

        let summary = chip_sources_summary(Some(&bundle), &chips, true);
        assert_eq!(summary["installedCount"], 1);
        assert_eq!(
            summary["chipSources"]["op-slot-bind"]["source"],
            "local_chips"
        );
        assert_eq!(
            summary["chipDigests"]["op-slot-bind"],
            expected_sha.as_str()
        );
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn harvest_exports_recovery_witness_and_teacher_escalated_metadata() {
        let base = std::env::temp_dir().join(format!(
            "nnbrowser-harvest-meta-{}",
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let db_path = base.join("state.sqlite3");
        let foundry = base.join("foundry");
        fs::create_dir_all(&base).unwrap();
        let db = BrowserDb::open(&db_path).unwrap();

        db.execute_one(
            "INSERT INTO episodes (run_id, profile_id, source_family, layout_family_hash, split_bucket, goal_kind, goal_json, status, stop_reason, bound_model_digest, max_steps, step_count, observation_complete, created_at_ms, updated_at_ms)
             VALUES ('run-meta-1', 'iso-meta', 'layout:1122334455667788', '1122334455667788', 'train', 'browser_goal', '{}', 'PausedHuman', 'HUMAN_HANDOFF_REQUIRED', 'd1', 10, 1, 1, 1700000000000, 1700000001000)",
            &[],
        ).unwrap();
        let frame_id = db.execute_one(
            "INSERT INTO viewport_frames (run_id, step_idx, doc_epoch, frame_rev, vw, vh, scroll_x, scroll_y, max_scroll_y, has_blocking_modal, created_at_ms)
             VALUES ('run-meta-1', 0, 1, 1, 1280, 800, 0, 0, 1000, 1, 1700000000000)",
            &[],
        ).unwrap();
        db.execute_one(
            "INSERT INTO recovery_witnesses (frame_id, witness_json) VALUES (?1, '{\"kind\":\"modal_dismissed\"}')",
            &[SqlParam::Int(frame_id)],
        ).unwrap();
        db.execute_one(
            "INSERT INTO viewport_elements (frame_id, run_id, elem_key, container_elem_key, tag, role, surface_kind, exposure_state, enabled, editable, clipped_x, clipped_y, clipped_w, clipped_h, hit_x, hit_y, effective_opacity, visible_label)
             VALUES (?1, 'run-meta-1', 'btn_a', 'card_1', 'button', 'button', 'control', 'exposed', 1, 0, 100, 100, 120, 40, 160, 120, 1.0, 'Open')",
            &[SqlParam::Int(frame_id)],
        ).unwrap();
        db.execute_one(
            "INSERT INTO viewport_elements (frame_id, run_id, elem_key, container_elem_key, tag, role, surface_kind, exposure_state, enabled, editable, clipped_x, clipped_y, clipped_w, clipped_h, hit_x, hit_y, effective_opacity, visible_label)
             VALUES (?1, 'run-meta-1', 'btn_b', 'card_2', 'button', 'button', 'control', 'exposed', 1, 0, 100, 200, 120, 40, 160, 220, 1.0, 'Open')",
            &[SqlParam::Int(frame_id)],
        ).unwrap();
        let cands = format!(
            r#"[{{"op":"MOUSE_CLICK_AT","elem":"btn_a","gate":true,"features":[{}]}},{{"op":"MOUSE_CLICK_AT","elem":"btn_b","gate":true,"features":[{}]}}]"#,
            vec!["0"; 64].join(","),
            vec!["0"; 64].join(",")
        );
        let dec_id = db.execute_one(
            "INSERT INTO decision_steps (run_id, step_idx, frame_id, source_family, layout_family_hash, split_bucket, is_anchor, bound_model_digest, chosen_idx, chosen_op, chosen_elem_key, candidates_json, gold_idx, label_status, label_reason)
             VALUES ('run-meta-1', 0, ?1, 'layout:1122334455667788', '1122334455667788', 'train', 0, 'teacher_ok:op-card-disambig:deadbeef', 0, 'MOUSE_CLICK_AT', 'btn_a', ?2, 0, 'labeled', 'required_progress_verified')",
            &[SqlParam::Int(frame_id), SqlParam::Text(cands)],
        ).unwrap();
        let rec_id = db.execute_one(
            "INSERT INTO receipts (run_id, step_idx, before_frame_id, after_frame_id, chosen_op, target_elem_key, actuation_status, no_effect)
             VALUES ('run-meta-1', 0, ?1, ?1, 'MOUSE_CLICK_AT', 'btn_a', 'executed', 0)",
            &[SqlParam::Int(frame_id)],
        ).unwrap();
        db.execute_one(
            "INSERT INTO decision_progress (decision_id, receipt_id, progressed, sub_progress_reason)
             VALUES (?1, ?2, 1, 'modal_closed')",
            &[SqlParam::Int(dec_id), SqlParam::Int(rec_id)],
        ).unwrap();

        let sum = harvest_browser_episodes_to_foundry(&db, &foundry, None, 20).unwrap();
        assert_eq!(sum.positive_steps_written, 1);
        assert_eq!(sum.recovery_witness_steps_written, 1);
        assert_eq!(sum.teacher_escalated_steps_written, 1);
        let daily_dir = foundry.join("operators/op-card-disambig/02_daily_shards");
        let shard_file = fs::read_dir(&daily_dir)
            .unwrap()
            .flatten()
            .map(|e| e.path())
            .find(|p| p.extension().and_then(|s| s.to_str()) == Some("jsonl"))
            .unwrap();
        let txt = fs::read_to_string(&shard_file).unwrap();
        assert!(txt.contains(r#""has_recovery_witness":true"#));
        assert!(txt.contains(r#""teacher_escalated":true"#));
        assert!(txt.contains(r#""teacher_accepted":true"#));
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn slot_bind_1280x720_keeps_lower_form_controls_in_primary_zone() {
        let mut frame = synthetic_frame();
        frame.vw = 1280.0;
        frame.vh = 720.0;
        let email = synthetic_elem("custemail", "input", "textbox", "email", "input", true, 24.0, 260.0, 240.0, 32.0, "Email", 0.30);
        // Matches real Chrome 1280x720 httpbin textarea hit_y = 556.19 (norm_y = 0.7725)
        let textarea = synthetic_elem("comments", "textarea", "textbox", "", "input", true, 24.0, 520.0, 320.0, 72.38, "Comments", 0.30);
        let ctx_rich = DecisionContext {
            step_idx: 0,
            max_steps: 24,
            refusal_count: 0,
            consecutive_waits: 0,
            stop_before_pay: true,
            allow_nav_back: false,
            submit_on_enter: false,
            frame,
            elements: vec![email, textarea],
            ledger: vec![crate::browser_features::LedgerCondition {
                cond_id: "c_rich".to_string(),
                cond_kind: "fill_slot".to_string(),
                slot_name: "comments".to_string(),
                expected_value: "hello".to_string(),
                target_count: 1,
                current_count: 0,
                required: true,
                status: "pending".to_string(),
                evidence: String::new(),
            }],
            collected_item_keys: std::collections::HashSet::new(),
            history_by_elem: std::collections::HashMap::new(),
            global_no_effect_ops: std::collections::HashSet::new(),
            cruise: None,
            lifecycle: Some(crate::browser_features::LifecycleContext {
                active_slot_role: Some(SlotRole::RichContent),
                ..Default::default()
            }),
        };
        let cands = crate::browser_features::enumerate_candidates(&ctx_rich);
        let (goal_rich, vecs_rich) = project_browser_boundary(BrowserChipId::SlotBind, &ctx_rich, &cands);
        assert_eq!(goal_rich[7], 1.0);
        let ta_pos = cands.iter().position(|c| c.target_elem_key == "comments").unwrap();
        assert_eq!(vecs_rich[ta_pos][30], 1.0, "vh=720 textarea must stay in x[30] primary zone");
        assert_eq!(vecs_rich[ta_pos][31], 0.0, "vh=720 textarea must not flip into footer zone");
    }
}
