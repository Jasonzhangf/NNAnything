// 64-slot ([0..63]) objective feature encoder for the Single Unified SQLite Table.
// Zero precomputed heuristic answer leakage; slot 62 explicitly separates slice_unobserved from observed false.

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum QueryKind {
    Symbols,
    Calls,
    ValueFlowOrigin,
    ValueFlowSink,
}

struct QuerySpec {
    wire: QueryKind,
    canonical: &'static str,
    aliases: &'static [&'static str],
    slot: usize,
}

// One row per query kind; aliases and model slots share the canonical identity.
// @table:protocols object=QueryKind module=nn-code-encoder protocol=query
const QUERY_SPECS: &[QuerySpec] = &[
    QuerySpec { wire: QueryKind::Symbols, canonical: "symbols", aliases: &[], slot: 0 },
    QuerySpec { wire: QueryKind::Calls, canonical: "calls", aliases: &["call-depth"], slot: 1 },
    QuerySpec { wire: QueryKind::ValueFlowOrigin, canonical: "value_flow_origin", aliases: &[], slot: 2 },
    QuerySpec { wire: QueryKind::ValueFlowSink, canonical: "value_flow_sink", aliases: &[], slot: 3 },
];

impl QueryKind {
    fn spec(&self) -> &'static QuerySpec {
        QUERY_SPECS.iter().find(|row| row.wire == *self).expect("query kind has a spec")
    }

    pub fn as_str(&self) -> &'static str {
        self.spec().canonical
    }

    pub fn from_str(s: &str) -> Option<Self> {
        QUERY_SPECS.iter().find(|row| row.canonical == s || row.aliases.contains(&s)).map(|row| row.wire)
    }

    pub fn slot(&self) -> usize {
        self.spec().slot
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum AtomicOp {
    RgExact,
    RgDeclPattern,
    RgImportExport,
    RgCallsite,
    RgConfig,
    ReadSlice,
    VerifyDeclAt,
    VerifyRefAt,
    VerifyCallAt,
    StopAchieved,
    StopNotFound,
    StopIncomplete,
}

struct OperationSpec {
    wire: AtomicOp,
    canonical: &'static str,
    slot: usize,
    terminal: bool,
}

// The model wire order is a persisted contract, independent of enum order.
// @table:protocols object=AtomicOp module=nn-code-encoder protocol=operation
const OPERATION_SPECS: &[OperationSpec] = &[
    OperationSpec { wire: AtomicOp::RgExact, canonical: "RG_EXACT", slot: 5, terminal: false },
    OperationSpec { wire: AtomicOp::RgDeclPattern, canonical: "RG_DECL_PATTERN", slot: 6, terminal: false },
    OperationSpec { wire: AtomicOp::RgImportExport, canonical: "RG_IMPORT_EXPORT", slot: 7, terminal: false },
    OperationSpec { wire: AtomicOp::RgCallsite, canonical: "RG_CALLSITE", slot: 8, terminal: false },
    OperationSpec { wire: AtomicOp::RgConfig, canonical: "RG_CONFIG", slot: 9, terminal: false },
    OperationSpec { wire: AtomicOp::ReadSlice, canonical: "READ_SLICE", slot: 10, terminal: false },
    OperationSpec { wire: AtomicOp::VerifyDeclAt, canonical: "VERIFY_DECL_AT", slot: 11, terminal: false },
    OperationSpec { wire: AtomicOp::VerifyRefAt, canonical: "VERIFY_REF_AT", slot: 12, terminal: false },
    OperationSpec { wire: AtomicOp::VerifyCallAt, canonical: "VERIFY_CALL_AT", slot: 13, terminal: false },
    OperationSpec { wire: AtomicOp::StopAchieved, canonical: "STOP_ACHIEVED", slot: 14, terminal: true },
    OperationSpec { wire: AtomicOp::StopNotFound, canonical: "STOP_NOT_FOUND", slot: 15, terminal: true },
    OperationSpec { wire: AtomicOp::StopIncomplete, canonical: "STOP_INCOMPLETE", slot: 16, terminal: true },
];

impl AtomicOp {
    pub fn terminals() -> impl Iterator<Item = Self> {
        OPERATION_SPECS.iter().filter(|row| row.terminal).map(|row| row.wire)
    }

    fn spec(&self) -> &'static OperationSpec {
        OPERATION_SPECS.iter().find(|row| row.wire == *self).expect("atomic op has a spec")
    }

    pub fn as_str(&self) -> &'static str {
        self.spec().canonical
    }

    pub fn from_str(s: &str) -> Option<Self> {
        OPERATION_SPECS.iter().find(|row| row.canonical == s).map(|row| row.wire)
    }

    pub fn slot(&self) -> usize {
        self.spec().slot
    }

    pub fn is_terminal(&self) -> bool {
        self.spec().terminal
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Lang {
    Ts,
    Js,
    Rust,
    Python,
    Cpp,
    Swift,
    ConfigOrOther,
    Ets,
    Dart,
}

pub struct LangSpec {
    pub owner: Lang,
    pub extensions: &'static [&'static str],
    pub exact_names: &'static [&'static str],
    aliases: &'static [&'static str], // canonical spelling first
    lexer: &'static str,
    slot: usize,
}

// @table:protocols object=Lang module=nn-code-encoder protocol=language-extension
// Exact filenames take precedence over extensions. Keep the 64-wire layout:
// ArkTS shares TypeScript's slot; Dart uses the existing other-language wire.
pub const LANG_SPEC_TABLE: &[LangSpec] = &[
    LangSpec { owner: Lang::ConfigOrOther, aliases: &["config", "other"], lexer: "javascript", slot: 23, extensions: &[], exact_names: &[
        "cargo.toml", "tsconfig.json", "jsconfig.json", "package.json",
        "pyproject.toml", "cmakelists.txt", "package.swift",
    ] },
    LangSpec { owner: Lang::Ts, aliases: &["ts", "typescript", "tsjs"], lexer: "typescript", slot: 17, extensions: &[".ts", ".tsx", ".mts", ".cts"], exact_names: &[] },
    LangSpec { owner: Lang::Js, aliases: &["js", "javascript"], lexer: "javascript", slot: 18, extensions: &[".js", ".jsx", ".mjs", ".cjs"], exact_names: &[] },
    LangSpec { owner: Lang::Rust, aliases: &["rust", "rs"], lexer: "rust", slot: 19, extensions: &[".rs"], exact_names: &[] },
    LangSpec { owner: Lang::Python, aliases: &["python", "py"], lexer: "python", slot: 20, extensions: &[".py"], exact_names: &[] },
    LangSpec { owner: Lang::Cpp, aliases: &["cpp", "c++", "cc", "cxx", "hpp", "h"], lexer: "cpp", slot: 21, extensions: &[".cpp", ".cc", ".cxx", ".hpp", ".hh", ".h"], exact_names: &[] },
    LangSpec { owner: Lang::Swift, aliases: &["swift"], lexer: "swift", slot: 22, extensions: &[".swift"], exact_names: &[] },
    LangSpec { owner: Lang::Ets, aliases: &["ets", "arkts"], lexer: "typescript", slot: 17, extensions: &[".ets"], exact_names: &[] },
    LangSpec { owner: Lang::Dart, aliases: &["dart", "flutter"], lexer: "dart", slot: 23, extensions: &[".dart"], exact_names: &[] },
];

impl Lang {
    pub fn spec(self) -> &'static LangSpec {
        LANG_SPEC_TABLE.iter().find(|row| row.owner == self).unwrap()
    }

    pub fn cpp_call_conflicts(self, file_lang: Self) -> bool {
        file_lang != Self::ConfigOrOther && (self == Self::Cpp) != (file_lang == Self::Cpp)
    }

    pub fn as_str(&self) -> &'static str { self.spec().aliases[0] }
    pub fn lexer_lang(&self) -> &'static str { self.spec().lexer }
    pub fn slot(&self) -> usize { self.spec().slot }

    pub fn from_alias(raw: &str) -> Option<Self> {
        LANG_SPEC_TABLE.iter().find(|spec| spec.aliases.iter()
            .any(|alias| alias.eq_ignore_ascii_case(raw.trim()))).map(|spec| spec.owner)
    }

    pub fn detect_from_path(rel_path: &str) -> Self {
        let low = rel_path.rsplit('/').next().unwrap().to_ascii_lowercase();
        LANG_SPEC_TABLE.iter()
            .find(|spec| spec.exact_names.contains(&low.as_str()) ||
                spec.extensions.iter().any(|suffix| low.ends_with(suffix)))
            .map_or(Self::ConfigOrOther, |spec| spec.owner)
    }
}

#[derive(Clone, Debug, Default)]
pub struct TableGlobalStats {
    pub steps_executed: usize,
    pub max_steps: usize,
    pub has_full_exact_rg: bool,
    pub latest_rg_truncated: bool,
    pub total_rg_hits: usize,
    pub unverified_hits: usize,
    pub slice_observed_hits: usize,
    pub verified_matches: usize,
    pub verified_non_matches: usize,
    pub pending_dep_hops: usize,
    pub frontier_call_hops: usize,
    pub config_observed: bool,
    pub blocking_gaps: usize,
    pub unrelated_gaps: usize,
    pub anchor_verified: bool,
    pub remaining_depth_ratio: f64,
    pub prior_refusal_on_stop: bool,
}

#[derive(Clone, Debug)]
pub struct CandidateTargetFeatures {
    pub is_scope_dir: bool,
    pub is_anchor_file: bool,
    pub dir_distance_inv: f64,
    pub file_hit_density: f64,
    pub line_exact_ident: bool,
    pub line_has_decl_kw: bool,
    pub line_has_export_pub: bool,
    pub line_has_import_use: bool,
    pub line_has_call_paren: bool,
    pub line_has_assign_op: bool,
    pub line_in_comment_or_str_hint: bool,
    pub file_is_test: bool,
    pub file_is_module_entry: bool,
    pub matches_pending_dep: bool,
    pub slice_already_read: bool,
    pub site_already_verified: bool,
    pub repeat_count_norm: f64,
    // Slice-only local features (valid only when slice_unobserved == false; 0.0 when unobserved)
    pub slice_enclosing_macro_or_cfg: bool,
    pub slice_local_shadow_hint: bool,
    pub slice_reexport_star_hint: bool,
    pub slice_call_arity_compat: bool,
    pub hop_distance_inv: f64,
    pub slice_unobserved: bool, // Slot 62 explicit missingness mask
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Feature {
    HasFullExactRg,
    LatestRgTruncated,
    PendingUnverified,
    VerifiedMatches,
    PendingDepHops,
    BlockingGaps,
    MatchesPendingDep,
}

struct FeatureSpec {
    wire: Feature,
    slot: usize,
}

// One row per feature shared by encoding and counterfactual replay; slots are persisted.
// @table:protocols object=Feature module=nn-code-encoder protocol=feature
const FEATURE_SPECS: &[FeatureSpec] = &[
    FeatureSpec { wire: Feature::HasFullExactRg, slot: 25 },
    FeatureSpec { wire: Feature::LatestRgTruncated, slot: 26 },
    FeatureSpec { wire: Feature::PendingUnverified, slot: 28 },
    FeatureSpec { wire: Feature::VerifiedMatches, slot: 29 },
    FeatureSpec { wire: Feature::PendingDepHops, slot: 31 },
    FeatureSpec { wire: Feature::BlockingGaps, slot: 34 },
    FeatureSpec { wire: Feature::MatchesPendingDep, slot: 53 },
];

impl Feature {
    pub fn slot(self) -> usize {
        FEATURE_SPECS.iter().find(|row| row.wire == self).expect("shared feature has a spec").slot
    }
}

impl Default for CandidateTargetFeatures {
    fn default() -> Self {
        Self {
            is_scope_dir: false,
            is_anchor_file: false,
            dir_distance_inv: 0.0,
            file_hit_density: 0.0,
            line_exact_ident: false,
            line_has_decl_kw: false,
            line_has_export_pub: false,
            line_has_import_use: false,
            line_has_call_paren: false,
            line_has_assign_op: false,
            line_in_comment_or_str_hint: false,
            file_is_test: false,
            file_is_module_entry: false,
            matches_pending_dep: false,
            slice_already_read: false,
            site_already_verified: false,
            repeat_count_norm: 0.0,
            slice_enclosing_macro_or_cfg: false,
            slice_local_shadow_hint: false,
            slice_reexport_star_hint: false,
            slice_call_arity_compat: false,
            hop_distance_inv: 1.0,
            slice_unobserved: true,
        }
    }
}

fn b01(b: bool) -> f64 {
    if b { 1.0 } else { 0.0 }
}

fn clamp01(v: f64) -> f64 {
    if !v.is_finite() {
        0.0
    } else {
        v.clamp(0.0, 1.0)
    }
}

fn log_norm(n: usize) -> f64 {
    clamp01(((1.0 + n as f64).ln()) / 8.0)
}

pub fn encode_candidate_64(
    query_kind: QueryKind,
    result_mode_all: bool,
    op: AtomicOp,
    lang: Lang,
    g: &TableGlobalStats,
    t: &CandidateTargetFeatures,
) -> [f64; 64] {
    let mut x = [0.0f64; 64];

    // Slots 0..4: Query Contract
    x[query_kind.slot()] = 1.0;
    x[4] = b01(result_mode_all);

    // Slots 5..16: Candidate Atomic Operator one-hot
    x[op.slot()] = 1.0;

    // Slots 17..23: Target Language one-hot
    x[lang.slot()] = 1.0;

    // Slots 24..39: Objective SQLite Table Aggregate Statistics
    let max_s = g.max_steps.max(1) as f64;
    let pending_unverified = g.unverified_hits + g.slice_observed_hits;
    x[24] = clamp01(g.steps_executed as f64 / max_s);
    x[Feature::HasFullExactRg.slot()] = b01(g.has_full_exact_rg);
    x[Feature::LatestRgTruncated.slot()] = b01(g.latest_rg_truncated);
    x[27] = clamp01(pending_unverified as f64 / (g.total_rg_hits.max(1) as f64));
    x[Feature::PendingUnverified.slot()] = log_norm(pending_unverified);
    x[Feature::VerifiedMatches.slot()] = log_norm(g.verified_matches);
    x[30] = log_norm(g.verified_non_matches);
    x[Feature::PendingDepHops.slot()] = log_norm(g.pending_dep_hops);
    x[32] = log_norm(g.frontier_call_hops);
    x[33] = b01(g.config_observed);
    x[Feature::BlockingGaps.slot()] = log_norm(g.blocking_gaps);
    x[35] = log_norm(g.unrelated_gaps);
    x[36] = b01(g.anchor_verified);
    x[37] = clamp01(g.remaining_depth_ratio);
    x[38] = b01(g.prior_refusal_on_stop);
    x[39] = b01(g.has_full_exact_rg && g.total_rg_hits == 0 && g.pending_dep_hops == 0);

    // Slots 40..63: Candidate Target Local Evidence Features
    if !op.is_terminal() {
        x[40] = b01(t.is_scope_dir);
        x[41] = b01(t.is_anchor_file);
        x[42] = clamp01(t.dir_distance_inv);
        x[43] = clamp01(t.file_hit_density);
        x[44] = b01(t.line_exact_ident);
        x[45] = b01(t.line_has_decl_kw);
        x[46] = b01(t.line_has_export_pub);
        x[47] = b01(t.line_has_import_use);
        x[48] = b01(t.line_has_call_paren);
        x[49] = b01(t.line_has_assign_op);
        x[50] = b01(t.line_in_comment_or_str_hint);
        x[51] = b01(t.file_is_test);
        x[52] = b01(t.file_is_module_entry);
        x[Feature::MatchesPendingDep.slot()] = b01(t.matches_pending_dep);
        x[54] = b01(t.slice_already_read);
        x[55] = b01(t.site_already_verified);
        x[56] = clamp01(t.repeat_count_norm);
        if !t.slice_unobserved {
            x[57] = b01(t.slice_enclosing_macro_or_cfg);
            x[58] = b01(t.slice_local_shadow_hint);
            x[59] = b01(t.slice_reexport_star_hint);
            x[60] = b01(t.slice_call_arity_compat);
        }
        x[61] = clamp01(t.hop_distance_inv);
        x[62] = b01(t.slice_unobserved);
    } else {
        x[62] = 0.0;
    }

    // Slot 63: Constant bias anchor
    x[63] = 1.0;
    x
}

pub fn features_to_blob(vec: &[f64; 64]) -> [u8; 512] {
    let mut out = [0u8; 512];
    for (i, &v) in vec.iter().enumerate() {
        let bytes = v.to_le_bytes();
        out[i * 8..i * 8 + 8].copy_from_slice(&bytes);
    }
    out
}

pub fn blob_to_features(blob: &[u8]) -> Result<[f64; 64], String> {
    if blob.len() != 512 {
        return Err(format!("invalid features_blob byte size: {}", blob.len()));
    }
    let mut out = [0.0f64; 64];
    for i in 0..64 {
        let j = i * 8;
        let v = f64::from_le_bytes([
            blob[j], blob[j + 1], blob[j + 2], blob[j + 3],
            blob[j + 4], blob[j + 5], blob[j + 6], blob[j + 7],
        ]);
        if !v.is_finite() {
            return Err(format!("non-finite float in features_blob slot {i}"));
        }
        out[i] = v;
    }
    Ok(out)
}

#[cfg(test)]
mod operation_spec_tests {
    use super::*;
    use std::collections::BTreeSet;

    #[test]
    fn names_aliases_and_slots_are_unique_and_round_trip() {
        let mut names = BTreeSet::new();
        let mut slots = BTreeSet::new();
        for row in OPERATION_SPECS {
            assert!(names.insert(row.canonical));
            assert!(slots.insert(row.slot));
            assert_eq!(AtomicOp::from_str(row.wire.as_str()), Some(row.wire));
            assert_eq!(row.wire.slot(), row.slot);
            assert_eq!(row.wire.is_terminal(), row.terminal);
        }
        assert_eq!(slots, (5..17).collect());
        names.clear();
        slots.clear();
        for row in QUERY_SPECS {
            assert!(slots.insert(row.slot));
            for name in std::iter::once(&row.canonical).chain(row.aliases.iter()) {
                assert!(names.insert(name));
                assert_eq!(QueryKind::from_str(name), Some(row.wire));
            }
            assert_eq!(row.wire.as_str(), row.canonical);
        }
        assert_eq!(slots, (0..4).collect());
        assert_eq!(AtomicOp::from_str("UNKNOWN"), None);
        assert_eq!(QueryKind::from_str("unknown"), None);

        let g = TableGlobalStats {
            has_full_exact_rg: true, latest_rg_truncated: true,
            unverified_hits: 2, slice_observed_hits: 3, verified_matches: 4,
            pending_dep_hops: 6, blocking_gaps: 7, ..Default::default()
        };
        let t = CandidateTargetFeatures { matches_pending_dep: true, ..Default::default() };
        let encoded = encode_candidate_64(QueryKind::Symbols, true, AtomicOp::RgExact, Lang::Ts, &g, &t);
        slots.clear();
        for (row, (slot, value)) in FEATURE_SPECS.iter().zip([
            (25, 1.0), (26, 1.0), (28, log_norm(5)), (29, log_norm(4)),
            (31, log_norm(6)), (34, log_norm(7)), (53, 1.0),
        ]) {
            assert!(slots.insert(row.slot));
            assert_eq!(row.wire.slot(), slot);
            assert_eq!(encoded[slot], value);
        }
        assert_eq!(slots.len(), 7);
    }
}

#[cfg(test)]
mod permission_spec_tests {
    use super::*;
    use std::collections::BTreeSet;

    #[test]
    fn every_protocol_spec_has_permission_row() {
        let targets: BTreeSet<&str> = ENCODER_PERMISSIONS.iter().map(|r| r.target).collect();
        for row in QUERY_SPECS {
            let name = format!("{:?}", row.wire);
            assert!(targets.contains(name.as_str()), "missing permission for query {name}");
        }
        for row in OPERATION_SPECS {
            let name = format!("{:?}", row.wire);
            assert!(targets.contains(name.as_str()), "missing permission for op {name}");
        }
        for row in FEATURE_SPECS {
            let name = format!("{:?}", row.wire);
            assert!(targets.contains(name.as_str()), "missing permission for feature {name}");
        }
    }
}

#[allow(dead_code)]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct EncoderPermissionRow {
    pub actor: &'static str,
    pub channel: &'static str,
    pub target: &'static str,
    pub effect: &'static str,
    pub guard: &'static str,
}

// @table:permissions module=nn-code-encoder
pub const ENCODER_PERMISSIONS: &[EncoderPermissionRow] = &[
    // Query kinds
    EncoderPermissionRow { actor: "nn-code-cli", channel: "local-cli", target: "Symbols", effect: "Read", guard: "confined_authorized_scope" },
    EncoderPermissionRow { actor: "nn-code-cli", channel: "local-cli", target: "Calls", effect: "Read", guard: "confined_authorized_scope" },
    EncoderPermissionRow { actor: "nn-code-cli", channel: "local-cli", target: "ValueFlowOrigin", effect: "Read", guard: "confined_authorized_scope" },
    EncoderPermissionRow { actor: "nn-code-cli", channel: "local-cli", target: "ValueFlowSink", effect: "Read", guard: "confined_authorized_scope" },
    // Atomic operations
    EncoderPermissionRow { actor: "nn-code-cli", channel: "local-cli", target: "RgExact", effect: "Read", guard: "confined_authorized_scope" },
    EncoderPermissionRow { actor: "nn-code-cli", channel: "local-cli", target: "RgDeclPattern", effect: "Read", guard: "confined_authorized_scope" },
    EncoderPermissionRow { actor: "nn-code-cli", channel: "local-cli", target: "RgImportExport", effect: "Read", guard: "confined_authorized_scope" },
    EncoderPermissionRow { actor: "nn-code-cli", channel: "local-cli", target: "RgCallsite", effect: "Read", guard: "confined_authorized_scope" },
    EncoderPermissionRow { actor: "nn-code-cli", channel: "local-cli", target: "RgConfig", effect: "Read", guard: "confined_authorized_scope" },
    EncoderPermissionRow { actor: "nn-code-cli", channel: "local-cli", target: "ReadSlice", effect: "Read", guard: "confined_authorized_scope" },
    EncoderPermissionRow { actor: "nn-code-cli", channel: "local-cli", target: "VerifyDeclAt", effect: "Read", guard: "confined_authorized_scope" },
    EncoderPermissionRow { actor: "nn-code-cli", channel: "local-cli", target: "VerifyRefAt", effect: "Read", guard: "confined_authorized_scope" },
    EncoderPermissionRow { actor: "nn-code-cli", channel: "local-cli", target: "VerifyCallAt", effect: "Read", guard: "confined_authorized_scope" },
    EncoderPermissionRow { actor: "nn-code-cli", channel: "local-cli", target: "StopAchieved", effect: "Pure", guard: "valid_stop_table" },
    EncoderPermissionRow { actor: "nn-code-cli", channel: "local-cli", target: "StopNotFound", effect: "Pure", guard: "valid_stop_table" },
    EncoderPermissionRow { actor: "nn-code-cli", channel: "local-cli", target: "StopIncomplete", effect: "Pure", guard: "valid_stop_table" },
    // Shared encoder/replay features
    EncoderPermissionRow { actor: "nn-code-flywheel", channel: "sqlite-wal", target: "HasFullExactRg", effect: "Pure", guard: "readonly_table_fact" },
    EncoderPermissionRow { actor: "nn-code-flywheel", channel: "sqlite-wal", target: "LatestRgTruncated", effect: "Pure", guard: "readonly_table_fact" },
    EncoderPermissionRow { actor: "nn-code-flywheel", channel: "sqlite-wal", target: "PendingUnverified", effect: "Pure", guard: "readonly_table_fact" },
    EncoderPermissionRow { actor: "nn-code-flywheel", channel: "sqlite-wal", target: "VerifiedMatches", effect: "Pure", guard: "readonly_table_fact" },
    EncoderPermissionRow { actor: "nn-code-flywheel", channel: "sqlite-wal", target: "PendingDepHops", effect: "Pure", guard: "readonly_table_fact" },
    EncoderPermissionRow { actor: "nn-code-flywheel", channel: "sqlite-wal", target: "BlockingGaps", effect: "Pure", guard: "readonly_table_fact" },
    EncoderPermissionRow { actor: "nn-code-flywheel", channel: "sqlite-wal", target: "MatchesPendingDep", effect: "Pure", guard: "readonly_table_fact" },
];
// @endtable

#[test]
fn bug0034_language_ownership() {
    for (suffix, alias) in [("ets", "ArkTS"), ("dart", "Flutter")] {
        let lang = Lang::detect_from_path(&format!("src/X.{suffix}"));
        assert_ne!(lang, Lang::ConfigOrOther, "{suffix}");
        assert_eq!(Lang::from_alias(alias), Some(lang));
        assert_eq!(Lang::from_alias(suffix), Some(lang));
        assert_eq!(lang.as_str(), suffix);
    }
    let mut owners = std::collections::HashSet::new();
    for spec in LANG_SPEC_TABLE {
        assert!(owners.insert(spec.owner));
        for suffix in spec.extensions {
            assert_eq!(Lang::detect_from_path(&format!("x{suffix}")), spec.owner);
        }
    }
    assert_eq!(Lang::detect_from_path("Package.swift"), Lang::ConfigOrOther);
}
