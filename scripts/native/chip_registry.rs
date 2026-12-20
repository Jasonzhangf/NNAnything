// Single authoritative chip registry (@table:chips) for native Rust circuits.
// Every live StaticChain::bind_chips circuit is registered here; do not add
// dead rows before the corresponding circuit is wired.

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
];
// @endtable
