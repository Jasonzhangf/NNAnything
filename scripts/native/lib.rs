pub mod chip_registry;
pub mod computer_ir;
pub mod cua;
pub mod daemon;
pub mod gui_io;
pub mod gui_l1_perceive;
pub mod gui_l2_plan;
pub mod gui_tables;
pub mod json;
pub mod l0_action;
pub mod l0_encode;
pub mod l0_geom;
pub mod l0_ocr;
pub mod l0_pixel;
pub mod l0_safety;
pub mod l0_score;
pub mod nnbin;
pub mod policy;
pub mod sealed_chips;
pub mod sha256;

pub mod reason_ir;

pub mod semantic_contracts;

pub mod flywheel_core;

#[cfg(test)]
mod nnbin_tests;

#[cfg(test)]
mod nnbin_denominator_tests;

pub mod film;

pub mod train_entry;
#[cfg(test)]
mod train_entry_tests;

pub mod domain_encoders;

#[cfg(test)]
mod domain_encoders_tests;

#[cfg(test)]
mod nnbin_lineage_tests;
