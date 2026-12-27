//! Consolidated native Rust Computer Use (`cua`) single-writer runtime.

pub mod ax_diff;
pub mod candidate_ir;
pub mod chat_parser;
pub mod engine;
pub mod geometry;
pub mod grants;
pub mod nn_client;
pub mod platform;
pub mod tables;
pub mod types;

pub use engine::CuaEngine;
#[cfg(target_os = "macos")]
pub use platform::macos_watcher::MacosCuaWatcher;
pub use platform::{default_backend, AxQueryOptions, CaptureOptions, ClickOptions, DragOptions, PlatformBackend};
pub use types::{
    ConsentMode, CuaConfig, CuaError, CuaErrorCode, OpOutput, OpRequest, OpenPanelResult,
    RawCuaWatchEvent,
};
