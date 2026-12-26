use serde_json::{json, Value};
use std::process::ExitCode;

fn main() -> ExitCode {
    let mode = std::env::args().nth(1).unwrap_or_default();
    let input = serde_json::from_reader::<_,Value>(std::io::stdin().lock());
    let total = input.as_ref().ok().and_then(|v| v["groups"].as_array()).map(Vec::len);
    let result = input.map_err(|e| e.to_string()).and_then(|request| {
        if mode == "evaluator" && request.get("gate_requirements").is_none() {
            return Err("MISSING_gate_requirements".into());
        }
        // The request carries gate_requirements; None selects disk-loaded models.
        nn_native::train_entry::run(&mode, request, None)
    });
    match result {
        Ok(report) => {println!("{report}"); ExitCode::SUCCESS}
        Err(error) => {
            eprintln!("{}",json!({"mode":mode,"error":error,"total":total,"unassessed":total,"adoption":"not_applied","calibration":"uncalibrated"}));
            ExitCode::FAILURE
        }
    }
}
