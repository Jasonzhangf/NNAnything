//! `nn-daemon` CLI, resident server, and thin MCP stdio shim.
//!
//! Subcommands:
//!   nn-daemon serve [--socket <path>] [--http 127.0.0.1:<port>] [--data-dir <dir>] [--model <path>]
//!   nn-daemon status [--socket <path>]
//!   nn-daemon state [domain] [--socket <path>]
//!   nn-daemon watch <add|remove|list> [<json>] [--socket <path>]
//!   nn-daemon events [--since <seq>] [--domain <domain>] [--socket <path>]
//!   nn-daemon act <op> [<json>] [--expected-epoch <n>] [--socket <path>]
//!   nn-daemon ai <op> [<json>] [--socket <path>]
//!   nn-daemon train [<json>] [--socket <path>]
//!   nn-daemon mcp [--socket <path>]

use nn_native::daemon::ipc::{start_server, unix_http_request, unix_sse_tail};
use nn_native::daemon::{default_data_dir, default_socket_path, DaemonConfig, DaemonRuntime};
use serde_json::{json, Value};
use std::env;
use std::io::{self, BufRead, Write};
use std::path::{Path, PathBuf};
use std::process;
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;
use std::time::Duration;

static STOP_REQUESTED: AtomicBool = AtomicBool::new(false);

extern "C" fn on_signal(_sig: libc::c_int) {
    STOP_REQUESTED.store(true, Ordering::SeqCst);
}

fn install_signal_handlers() {
    unsafe {
        libc::signal(libc::SIGINT, on_signal as *const () as libc::sighandler_t);
        libc::signal(libc::SIGTERM, on_signal as *const () as libc::sighandler_t);
    }
}

fn print_usage() {
    eprintln!(
        "Usage:
  nn-daemon serve [--socket <path>] [--http 127.0.0.1:<port>] [--data-dir <dir>] [--model <path>]
  nn-daemon status [--socket <path>]
  nn-daemon state [cua|code|browser] [--socket <path>]
  nn-daemon watch <add|remove|list> [<json>] [--socket <path>]
  nn-daemon events [--since <seq>] [--domain <domain>] [--socket <path>]
  nn-daemon act <op> [<json>] [--expected-epoch <n>] [--socket <path>]
  nn-daemon ai <new_topic|ask_turn|answer_choice|attach_folder> [<json>] [--socket <path>]
  nn-daemon train [<json>] [--socket <path>]
  nn-daemon mcp [--socket <path>]"
    );
}

fn take_socket_flag(args: &mut Vec<String>) -> PathBuf {
    let mut i = 0;
    while i < args.len() {
        if args[i] == "--socket" && i + 1 < args.len() {
            let p = PathBuf::from(args[i + 1].clone());
            args.drain(i..i + 2);
            return p;
        }
        i += 1;
    }
    if let Some(p) = env::var_os("NN_DAEMON_SOCKET") {
        return PathBuf::from(p);
    }
    default_socket_path(&default_data_dir())
}

fn cmd_serve(args: &[String]) -> Result<(), String> {
    let mut data_dir = default_data_dir();
    let mut socket_override: Option<PathBuf> = None;
    let mut http_addr: Option<String> = None;
    let mut model_override: Option<PathBuf> = None;

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--data-dir" if i + 1 < args.len() => {
                data_dir = PathBuf::from(&args[i + 1]);
                i += 2;
            }
            "--socket" if i + 1 < args.len() => {
                socket_override = Some(PathBuf::from(&args[i + 1]));
                i += 2;
            }
            "--http" if i + 1 < args.len() => {
                http_addr = Some(args[i + 1].clone());
                i += 2;
            }
            "--model" if i + 1 < args.len() => {
                model_override = Some(PathBuf::from(&args[i + 1]));
                i += 2;
            }
            other => return Err(format!("unknown serve option: {other}")),
        }
    }

    let mut cfg = DaemonConfig::with_defaults(data_dir);
    if let Some(s) = socket_override {
        cfg.socket_path = s;
    }
    cfg.http_addr = http_addr;
    if let Some(m) = model_override {
        cfg.model_path = m;
    }

    install_signal_handlers();
    let rt = DaemonRuntime::new(cfg)?;
    let _ = rt.start_watcher();
    let server = start_server(rt)?;

    let mut info = json!({
        "status": "listening",
        "socket": server.socket_path().display().to_string(),
    });
    if let Some(addr) = server.http_local_addr() {
        info["http"] = Value::String(format!("http://{addr}"));
    }
    println!("{info}");
    let _ = io::stdout().flush();

    while !STOP_REQUESTED.load(Ordering::Acquire) {
        thread::sleep(Duration::from_millis(100));
    }
    server.stop();
    Ok(())
}

fn parse_json_arg(raw: Option<&str>) -> Result<Value, String> {
    match raw {
        None | Some("") => Ok(json!({})),
        Some(s) => serde_json::from_str(s).map_err(|e| format!("invalid json arg: {e}")),
    }
}

fn print_response_and_exit(status: u16, body: &str) -> ! {
    println!("{body}");
    if (200..300).contains(&status) {
        process::exit(0);
    } else if status == 409 {
        process::exit(3);
    } else {
        process::exit(1);
    }
}

fn cmd_mcp(socket: &Path) -> Result<(), String> {
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut out = stdout.lock();

    let tools = json!([
        {
            "name": "nn_state",
            "description": "Read cached world-state and monotonic epoch from nn-daemon (<1ms).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "domain": { "type": "string", "enum": ["cua", "code", "browser"] }
                }
            }
        },
        {
            "name": "nn_watch",
            "description": "Add, remove, or list event-driven watched apps/targets on nn-daemon.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "action": { "type": "string", "enum": ["add", "remove", "list"] },
                    "domain": { "type": "string" },
                    "bundleId": { "type": "string" },
                    "app": { "type": "string" },
                    "pid": { "type": "integer" },
                    "mode": { "type": "string" },
                    "targetId": { "type": "string" }
                }
            }
        },
        {
            "name": "nn_act",
            "description": "Execute one CUA or ai.* operation via nn-daemon with single-actor lease and optional expectedEpoch fencing.",
            "inputSchema": {
                "type": "object",
                "required": ["op"],
                "properties": {
                    "op": { "type": "string" },
                    "domain": { "type": "string" },
                    "expectedEpoch": { "type": "integer" },
                    "args": { "type": "object" }
                }
            }
        },
        {
            "name": "nn_ai_turn",
            "description": "Run a unified AI desktop app turn (ai.ask_turn / ai.new_topic / ai.answer_choice / ai.attach_folder).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "op": { "type": "string", "enum": ["ai.ask_turn", "ai.new_topic", "ai.answer_choice", "ai.attach_folder"] },
                    "app": { "type": "string" },
                    "prompt": { "type": "string" },
                    "args": { "type": "object" }
                }
            }
        },
        {
            "name": "nn_train",
            "description": "Trigger an offline/idle 5-gate NNBIN v2 flywheel training cycle on nn-daemon.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "promote": { "type": "boolean" },
                    "epochs": { "type": "integer" },
                    "lr": { "type": "number" },
                    "min_dev_groups": { "type": "integer" }
                }
            }
        }
    ]);

    for line_res in stdin.lock().lines() {
        let line = line_res.map_err(|e| e.to_string())?;
        if line.trim().is_empty() {
            continue;
        }
        let msg: Value = match serde_json::from_str(&line) {
            Ok(v) => v,
            Err(e) => {
                let err_resp = json!({
                    "jsonrpc": "2.0",
                    "id": null,
                    "error": { "code": -32700, "message": format!("parse error: {e}") }
                });
                writeln!(out, "{err_resp}").map_err(|e| e.to_string())?;
                out.flush().map_err(|e| e.to_string())?;
                continue;
            }
        };
        let id = msg.get("id").cloned().unwrap_or(Value::Null);
        let method = msg.get("method").and_then(|v| v.as_str()).unwrap_or("");
        if method.starts_with("notifications/") {
            continue;
        }

        let resp = match method {
            "initialize" => json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": {
                    "protocolVersion": "2024-11-05",
                    "capabilities": { "tools": {} },
                    "serverInfo": { "name": "nn-daemon", "version": "0.1.0" }
                }
            }),
            "tools/list" => json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": { "tools": tools }
            }),
            "tools/call" => {
                let params = msg.get("params").cloned().unwrap_or_else(|| json!({}));
                let name = params.get("name").and_then(|v| v.as_str()).unwrap_or("");
                let arguments = params.get("arguments").cloned().unwrap_or_else(|| json!({}));
                let forwarded = match name {
                    "nn_state" => {
                        let path = match arguments.get("domain").and_then(|v| v.as_str()) {
                            Some(d) => format!("/v1/state/{d}"),
                            None => "/v1/state".to_string(),
                        };
                        unix_http_request(socket, "GET", &path, None, Duration::from_secs(10))
                    }
                    "nn_watch" => unix_http_request(
                        socket,
                        "POST",
                        "/v1/watch",
                        Some(&arguments.to_string()),
                        Duration::from_secs(15),
                    ),
                    "nn_act" => unix_http_request(
                        socket,
                        "POST",
                        "/v1/act",
                        Some(&arguments.to_string()),
                        Duration::from_secs(120),
                    ),
                    "nn_ai_turn" => {
                        let op = arguments
                            .get("op")
                            .and_then(|v| v.as_str())
                            .unwrap_or("ai.ask_turn");
                        let args_obj = arguments
                            .get("args")
                            .cloned()
                            .unwrap_or_else(|| arguments.clone());
                        let body = json!({ "op": op, "args": args_obj });
                        unix_http_request(
                            socket,
                            "POST",
                            "/v1/act",
                            Some(&body.to_string()),
                            Duration::from_secs(120),
                        )
                    }
                    "nn_train" => unix_http_request(
                        socket,
                        "POST",
                        "/v2/train",
                        Some(&arguments.to_string()),
                        Duration::from_secs(180),
                    ),
                    other => Err(format!("unknown tool: {other}")),
                };

                match forwarded {
                    Ok((code, body)) => json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": {
                            "content": [{ "type": "text", "text": body }],
                            "isError": !(200..300).contains(&code)
                        }
                    }),
                    Err(err) => json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": {
                            "content": [{ "type": "text", "text": err }],
                            "isError": true
                        }
                    }),
                }
            }
            other => json!({
                "jsonrpc": "2.0",
                "id": id,
                "error": { "code": -32601, "message": format!("method not found: {other}") }
            }),
        };
        writeln!(out, "{resp}").map_err(|e| e.to_string())?;
        out.flush().map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn main() {
    let mut args: Vec<String> = env::args().skip(1).collect();
    if args.is_empty() || matches!(args[0].as_str(), "--help" | "-h" | "help") {
        print_usage();
        process::exit(if args.is_empty() { 1 } else { 0 });
    }
    let cmd = args.remove(0);

    if cmd == "serve" {
        if let Err(e) = cmd_serve(&args) {
            eprintln!("nn-daemon serve error: {e}");
            process::exit(1);
        }
        return;
    }

    let socket = take_socket_flag(&mut args);
    match cmd.as_str() {
        "status" => {
            match unix_http_request(&socket, "GET", "/health", None, Duration::from_secs(5)) {
                Ok((st, body)) => print_response_and_exit(st, &body),
                Err(e) => {
                    eprintln!("{e}");
                    process::exit(2);
                }
            }
        }
        "state" => {
            let path = args
                .first()
                .map(|d| format!("/v1/state/{d}"))
                .unwrap_or_else(|| "/v1/state".to_string());
            match unix_http_request(&socket, "GET", &path, None, Duration::from_secs(5)) {
                Ok((st, body)) => print_response_and_exit(st, &body),
                Err(e) => {
                    eprintln!("{e}");
                    process::exit(2);
                }
            }
        }
        "watch" => {
            let action = args.first().map(|s| s.as_str()).unwrap_or("list");
            let mut body = match parse_json_arg(args.get(1).map(|s| s.as_str())) {
                Ok(v) => v,
                Err(e) => {
                    eprintln!("{e}");
                    process::exit(1);
                }
            };
            if let Some(obj) = body.as_object_mut() {
                obj.entry("action".to_string())
                    .or_insert_with(|| Value::String(action.to_string()));
            }
            match unix_http_request(
                &socket,
                "POST",
                "/v1/watch",
                Some(&body.to_string()),
                Duration::from_secs(15),
            ) {
                Ok((st, resp)) => print_response_and_exit(st, &resp),
                Err(e) => {
                    eprintln!("{e}");
                    process::exit(2);
                }
            }
        }
        "events" => {
            let mut since = 0u64;
            let mut domain: Option<String> = None;
            let mut i = 0;
            while i < args.len() {
                match args[i].as_str() {
                    "--since" if i + 1 < args.len() => {
                        since = args[i + 1].parse::<u64>().unwrap_or(0);
                        i += 2;
                    }
                    "--domain" if i + 1 < args.len() => {
                        domain = Some(args[i + 1].clone());
                        i += 2;
                    }
                    other => {
                        eprintln!("unknown events option: {other}");
                        process::exit(1);
                    }
                }
            }
            if let Err(e) = unix_sse_tail(&socket, since, domain.as_deref(), &mut |line| {
                println!("{line}");
                let _ = io::stdout().flush();
                true
            }) {
                eprintln!("{e}");
                process::exit(2);
            }
        }
        "act" => {
            if args.is_empty() {
                eprintln!("Usage: nn-daemon act <op> [<json>] [--expected-epoch <n>]");
                process::exit(1);
            }
            let op = args.remove(0);
            let mut expected_epoch: Option<u64> = None;
            let mut i = 0;
            while i < args.len() {
                if args[i] == "--expected-epoch" && i + 1 < args.len() {
                    expected_epoch = args[i + 1].parse::<u64>().ok();
                    args.drain(i..i + 2);
                } else {
                    i += 1;
                }
            }
            let op_args = match parse_json_arg(args.first().map(|s| s.as_str())) {
                Ok(v) => v,
                Err(e) => {
                    eprintln!("{e}");
                    process::exit(1);
                }
            };
            let mut payload = json!({ "op": op, "args": op_args });
            if let Some(ep) = expected_epoch {
                payload["expectedEpoch"] = Value::from(ep);
            }
            match unix_http_request(
                &socket,
                "POST",
                "/v1/act",
                Some(&payload.to_string()),
                Duration::from_secs(120),
            ) {
                Ok((st, resp)) => print_response_and_exit(st, &resp),
                Err(e) => {
                    eprintln!("{e}");
                    process::exit(2);
                }
            }
        }
        "ai" => {
            if args.is_empty() {
                eprintln!("Usage: nn-daemon ai <new_topic|ask_turn|answer_choice|attach_folder> [<json>]");
                process::exit(1);
            }
            let raw_op = args.remove(0);
            let op = if raw_op.starts_with("ai.") {
                raw_op
            } else {
                format!("ai.{raw_op}")
            };
            let op_args = match parse_json_arg(args.first().map(|s| s.as_str())) {
                Ok(v) => v,
                Err(e) => {
                    eprintln!("{e}");
                    process::exit(1);
                }
            };
            let payload = json!({ "op": op, "args": op_args });
            match unix_http_request(
                &socket,
                "POST",
                "/v1/act",
                Some(&payload.to_string()),
                Duration::from_secs(150),
            ) {
                Ok((st, resp)) => print_response_and_exit(st, &resp),
                Err(e) => {
                    eprintln!("{e}");
                    process::exit(2);
                }
            }
        }
        "train" => {
            let body = match parse_json_arg(args.first().map(|s| s.as_str())) {
                Ok(v) => v,
                Err(e) => {
                    eprintln!("{e}");
                    process::exit(1);
                }
            };
            match unix_http_request(
                &socket,
                "POST",
                "/v2/train",
                Some(&body.to_string()),
                Duration::from_secs(180),
            ) {
                Ok((st, resp)) => print_response_and_exit(st, &resp),
                Err(e) => {
                    eprintln!("{e}");
                    process::exit(2);
                }
            }
        }
        "mcp" => {
            if let Err(e) = cmd_mcp(&socket) {
                eprintln!("nn-daemon mcp error: {e}");
                process::exit(1);
            }
        }
        other => {
            eprintln!("unknown subcommand: {other}");
            print_usage();
            process::exit(1);
        }
    }
}
