use std::env;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode, Stdio};
use std::time::{SystemTime, UNIX_EPOCH};

fn resolve_home_dir() -> Option<PathBuf> {
    env::var_os("HOME")
        .or_else(|| env::var_os("USERPROFILE"))
        .map(PathBuf::from)
}

fn resolve_runner_path() -> Result<PathBuf, String> {
    if let Some(explicit) = env::var_os("NN_CODE_RUNNER") {
        let path = PathBuf::from(explicit);
        if path.is_file() {
            return Ok(path);
        }
        return Err(format!("NN_CODE_RUNNER not found: {}", path.display()));
    }

    let raw_exe = env::current_exe().map_err(|e| format!("failed to resolve current_exe: {e}"))?;
    let exe = fs::canonicalize(&raw_exe).unwrap_or(raw_exe);
    let exe_dir = exe.parent().ok_or_else(|| "executable has no parent directory".to_string())?;
    let candidates = [
        exe_dir.join("../../application/cli-runner/nn-code.mjs"),
        exe_dir.join("../application/cli-runner/nn-code.mjs"),
        PathBuf::from("application/cli-runner/nn-code.mjs"),
    ];
    for candidate in &candidates {
        if candidate.is_file() {
            return fs::canonicalize(candidate).or_else(|_| Ok(candidate.clone()));
        }
    }
    Err("unable to locate application/cli-runner/nn-code.mjs".to_string())
}

fn json_escape(input: &str) -> String {
    let mut out = String::with_capacity(input.len() + 2);
    out.push('"');
    for ch in input.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

fn append_debug_error(nn_node_dir: &Path, message: &str) {
    let _ = fs::create_dir_all(nn_node_dir);
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let line = format!(
        "{{\"schema\":\"nnanything.nn-code.bin-error.v1\",\"timestampMs\":{},\"error\":{}}}\n",
        ts,
        json_escape(message)
    );
    if let Ok(mut f) = OpenOptions::new()
        .create(true)
        .append(true)
        .open(nn_node_dir.join("debug.jsonl"))
    {
        let _ = f.write_all(line.as_bytes());
    }
}

fn main() -> ExitCode {
    let raw_args: Vec<String> = env::args().skip(1).collect();
    let no_debug = raw_args.iter().any(|a| a == "--no-debug")
        || env::var("NN_CODE_DEBUG").ok().as_deref() == Some("0");
    let no_log = raw_args.iter().any(|a| a == "--no-log");

    let nn_node_dir = env::var_os("NN_CODE_HOME")
        .map(PathBuf::from)
        .or_else(|| resolve_home_dir().map(|h| h.join(".nn-node")));

    if !no_log {
        if let Some(ref dir) = nn_node_dir {
            let _ = fs::create_dir_all(dir.join("logs"));
            let _ = fs::create_dir_all(dir.join("samples"));
        }
    }

    let runner = match resolve_runner_path() {
        Ok(p) => p,
        Err(err) => {
            if !no_debug && !no_log {
                if let Some(ref dir) = nn_node_dir {
                    append_debug_error(dir, &err);
                }
            }
            eprintln!("{err}");
            return ExitCode::from(1);
        }
    };

    let node_bin = env::var_os("NN_CODE_NODE").unwrap_or_else(|| "node".into());
    let mut cmd = Command::new(&node_bin);
    cmd.arg(&runner);
    cmd.args(&raw_args);
    cmd.stdin(Stdio::inherit());
    cmd.stdout(Stdio::inherit());
    cmd.stderr(Stdio::inherit());
    cmd.env("NN_CODE_DEBUG", if no_debug { "0" } else { "1" });
    if let Some(ref dir) = nn_node_dir {
        cmd.env("NN_CODE_HOME", dir);
    }

    match cmd.status() {
        Ok(status) => {
            if let Some(code) = status.code() {
                ExitCode::from((code & 0xff) as u8)
            } else {
                ExitCode::from(1)
            }
        }
        Err(err) => {
            let msg = format!("failed to launch node runner: {err}");
            if !no_debug && !no_log {
                if let Some(ref dir) = nn_node_dir {
                    append_debug_error(dir, &msg);
                }
            }
            eprintln!("{msg}");
            ExitCode::from(1)
        }
    }
}
