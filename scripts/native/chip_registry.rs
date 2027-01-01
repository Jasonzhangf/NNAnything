// Single authoritative chip registry (@table:chips) for native Rust circuits.
// Every live circuit built through the native static-chip bind API is registered
// here; do not add dead rows before the corresponding circuit is wired.
// Keep this prose free of the bind-call token: the strict netlist scanner has a
// known false positive that treats a prose mention as an unregistered circuit
// (upstream fix: appsdk netlist comment/boundary masking).

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct ChipRegistryRow {
    pub chip_id: &'static str,
    pub tier: &'static str,
    pub cold_policy: &'static str,
    pub in_port: &'static str,
    pub out_port: &'static str,
    pub effect: &'static str,
    pub owner: &'static str,
    pub sealed_ref: &'static str,
}

pub const MAX_L0_PORT_BYTES: usize = 64;
pub const MAX_PORT_BYTES: usize = 128;

pub const fn assert_port_size<T>() {
    assert!(std::mem::size_of::<T>() <= MAX_PORT_BYTES);
}

pub const fn assert_l0_port_size<T>() {
    assert!(std::mem::size_of::<T>() <= MAX_L0_PORT_BYTES);
}

const _: () = {
    assert_port_size::<ChipRegistryRow>();
    assert_l0_port_size::<crate::policy::Action<'static>>();
};

// @table:chips module=chip_registry
pub const CHIP_REGISTRY: &[ChipRegistryRow] = &[
    ChipRegistryRow {
        chip_id: "browser.observe",
        tier: "L2",
        cold_policy: "ParsedDriverFrame",
        in_port: "Observation",
        out_port: "Plan",
        effect: "Pure",
        owner: "nn_browser::browser_chips",
        sealed_ref: "",
    },
    ChipRegistryRow {
        chip_id: "browser.decide",
        tier: "L2",
        cold_policy: "Decision",
        in_port: "Stage",
        out_port: "Choice",
        effect: "Pure",
        owner: "nn_browser::browser_chips",
        sealed_ref: "",
    },
    ChipRegistryRow {
        chip_id: "browser.supervise",
        tier: "L2",
        cold_policy: "SqlParamRow",
        in_port: "Witness",
        out_port: "Label",
        effect: "Pure",
        owner: "nn_browser::browser_chips",
        sealed_ref: "",
    },
    ChipRegistryRow {
        chip_id: "nn-code.step",
        tier: "L2",
        cold_policy: "Query",
        in_port: "Stage",
        out_port: "Outcome",
        effect: "External",
        owner: "nn_code::code_chips",
        sealed_ref: "",
    },
    // 8 L0 pure shared chips (l0.nnbin_score shared across nn-gui, nn-browser, nn-code; l0.table_policy shared across browser circuits)
    ChipRegistryRow {
        chip_id: "l0.table_policy",
        tier: "L0",
        cold_policy: "BrowserPolicyTable",
        in_port: "PolicyFacts",
        out_port: "PolicyVerdict",
        effect: "Pure",
        owner: "browser_tables",
        sealed_ref: "",
    },
    ChipRegistryRow {
        chip_id: "l0.geom_nms",
        tier: "L0",
        cold_policy: "GeomNmsPolicy",
        in_port: "GeomCand",
        out_port: "Point",
        effect: "Pure",
        owner: "l0_geom",
        sealed_ref: "box-nms-chip@0.1.0",
    },
    ChipRegistryRow {
        chip_id: "l0.ocr_spatial",
        tier: "L0",
        cold_policy: "OcrSpatialPolicy",
        in_port: "OcrItem",
        out_port: "TextMatchResult",
        effect: "Pure",
        owner: "l0_ocr",
        sealed_ref: "",
    },
    ChipRegistryRow {
        chip_id: "l0.pixel_stats",
        tier: "L0",
        cold_policy: "PixelStatsPolicy",
        in_port: "RgbImage",
        out_port: "LumaStats",
        effect: "Pure",
        owner: "l0_pixel",
        sealed_ref: "",
    },
    ChipRegistryRow {
        chip_id: "l0.pca_encode64",
        tier: "L0",
        cold_policy: "PcaModel",
        in_port: "OcrFeat16",
        out_port: "Feature64",
        effect: "Pure",
        owner: "l0_encode",
        sealed_ref: "",
    },
    ChipRegistryRow {
        chip_id: "l0.nnbin_score",
        tier: "L0",
        cold_policy: "ScorePolicyTable",
        in_port: "Feature64",
        out_port: "ScoreHit",
        effect: "Pure",
        owner: "l0_score",
        sealed_ref: "score-gate-chip@0.1.0",
    },
    ChipRegistryRow {
        chip_id: "l0.safety_gate",
        tier: "L0",
        cold_policy: "SafetyPolicyTable",
        in_port: "WriteGuardInput",
        out_port: "SafetyVerdict",
        effect: "Pure",
        owner: "l0_safety",
        sealed_ref: "",
    },
    ChipRegistryRow {
        chip_id: "l0.action_format",
        tier: "L0",
        cold_policy: "ActionFormatPolicy",
        in_port: "DualThumbOrder",
        out_port: "ActionJson",
        effect: "Pure",
        owner: "l0_action",
        sealed_ref: "",
    },
    // 6 L1 pure computer-use perception & extraction circuits
    ChipRegistryRow {
        chip_id: "l1.layout_segment",
        tier: "L1",
        cold_policy: "LayoutPolicy",
        in_port: "LayoutStage",
        out_port: "LayoutOutput",
        effect: "Pure",
        owner: "gui_l1_perceive",
        sealed_ref: "",
    },
    ChipRegistryRow {
        chip_id: "l1.hier_controls",
        tier: "L1",
        cold_policy: "HierPolicySpec",
        in_port: "HierStage",
        out_port: "HierControlsOutput",
        effect: "Pure",
        owner: "gui_l1_perceive",
        sealed_ref: "",
    },
    ChipRegistryRow {
        chip_id: "l1.ext_widgets_state",
        tier: "L1",
        cold_policy: "ExtWidgetsCtx",
        in_port: "ExtStage",
        out_port: "ExtWidgetsOutput",
        effect: "Pure",
        owner: "gui_l1_perceive",
        sealed_ref: "",
    },
    ChipRegistryRow {
        chip_id: "l1.slider_perceive",
        tier: "L1",
        cold_policy: "SliderPolicy",
        in_port: "SliderStage",
        out_port: "SliderOutput",
        effect: "Pure",
        owner: "gui_l1_perceive",
        sealed_ref: "",
    },
    ChipRegistryRow {
        chip_id: "l1.copy_icon_perceive",
        tier: "L1",
        cold_policy: "RelayPolicy",
        in_port: "CopyStage",
        out_port: "CopyIconOutput",
        effect: "Pure",
        owner: "gui_l1_perceive",
        sealed_ref: "",
    },
    ChipRegistryRow {
        chip_id: "l1.data_extract",
        tier: "L1",
        cold_policy: "ExtractPolicy",
        in_port: "ExtractStage",
        out_port: "DataExtractOutput",
        effect: "Pure",
        owner: "gui_l1_perceive",
        sealed_ref: "",
    },
    // 5 L2 pure computer-use top-level planning & perception circuits
    ChipRegistryRow {
        chip_id: "l2.perceive_frame",
        tier: "L2",
        cold_policy: "PerceiveFramePolicy",
        in_port: "PerceiveFrameStage",
        out_port: "PerceiveFrameOutput",
        effect: "Pure",
        owner: "gui_l2_plan",
        sealed_ref: "",
    },
    ChipRegistryRow {
        chip_id: "l2.plan_click_or_role",
        tier: "L2",
        cold_policy: "ClickPlanPolicy",
        in_port: "ClickPlanStage",
        out_port: "PlanItemResult",
        effect: "Pure",
        owner: "gui_l2_plan",
        sealed_ref: "",
    },
    ChipRegistryRow {
        chip_id: "l2.plan_slider_set",
        tier: "L2",
        cold_policy: "SliderPolicy",
        in_port: "SliderPlanStage",
        out_port: "PlanItemResult",
        effect: "Pure",
        owner: "gui_l2_plan",
        sealed_ref: "",
    },
    ChipRegistryRow {
        chip_id: "l2.plan_cross_app_relay",
        tier: "L2",
        cold_policy: "RelayPolicy",
        in_port: "RelayPlanStage",
        out_port: "PlanItemResult",
        effect: "Pure",
        owner: "gui_l2_plan",
        sealed_ref: "",
    },
    ChipRegistryRow {
        chip_id: "l2.plan_wechat_ops",
        tier: "L2",
        cold_policy: "WechatOpsPolicy",
        in_port: "WechatOpsStage",
        out_port: "PlanItemResult",
        effect: "Pure",
        owner: "gui_l2_plan",
        sealed_ref: "",
    },
];
// @endtable
