//! Unified `nn` CLI & MCP stdio shim (`code`, `browser`, `cua`/`computer`, `ai`).
//!
//! Routes on the first argument (`domain`) with structured JSON parameters and
//! emits a uniform response envelope across `nn-code`, `nn-browser`, and `nn-daemon`.

use nn_native::daemon::ipc::{unix_http_request, unix_sse_tail};
use nn_native::daemon::router::{
    parse_call_envelope, parse_cli_invocation, wrap_daemon_response, wrap_facade_response,
    RoutePlan, RouterError, DEFAULT_SOCKET_ENV,
};
use nn_native::daemon::{default_data_dir, default_socket_path};
use serde_json::{json, Value};
use std::env;
use std::io::{self, BufRead, Write};
use std::path::{Path, PathBuf};
use std::process::{self, Command, Stdio};
use std::time::Duration;

const VERSION: &str = "0.1.0-unified";

fn print_usage() {
    eprintln!(
        "nn {VERSION} — Unified Neuro-Symbolic CLI & MCP Router

Usage:
  nn <code|browser|cua|computer|ai> <op> ['<json>'] [--expected-epoch <n>] [--socket <path>]
  nn call '{{\"domain\":\"...\",\"op\":\"...\",\"params\":{{...}},\"expectedEpoch\"?:n}}' [--socket <path>]
  nn reply <sessionId> <message> [--wait-idle-ms <n>] [--wait-for-reply] [--timeout-ms <n>] [--allow-overwrite-draft] [--expected-epoch <n>] [--socket <path>]
  nn status [--socket <path>]
  nn state [cua|code|browser] [--socket <path>]
  nn watch <add|remove|list> ['<json>'] [--socket <path>]
  nn events [--since <seq>] [--domain <cua|code|browser>] [--socket <path>]
  nn train <cua|code|browser> ['<json>'] [--socket <path>]
  nn trace <code|browser> '<json>'
  nn mcp [--socket <path>]

Unified Exit Codes:
  0  ok
  1  operation error / not found
  2  daemon unreachable / partial / truncated / feature collision
  3  conflict (409 STALE_EPOCH) or paused for human
  4  invalid args / unknown domain or param / policy rejected / missing profileId"
    );
}

fn resolve_socket(override_path: Option<&Path>) -> PathBuf {
    if let Some(p) = override_path {
        return p.to_path_buf();
    }
    if let Some(p) = env::var_os(DEFAULT_SOCKET_ENV) {
        return PathBuf::from(p);
    }
    default_socket_path(&default_data_dir())
}

fn resolve_facade_binary(name: &str) -> PathBuf {
    let env_key = match name {
        "nn-code" => "NN_CODE_BIN",
        "nn-browser" => "NN_BROWSER_BIN",
        _ => "",
    };
    if !env_key.is_empty() {
        if let Some(v) = env::var_os(env_key) {
            if !v.is_empty() {
                return PathBuf::from(v);
            }
        }
    }
    if let Some(home) = env::var_os("HOME") {
        let local = PathBuf::from(home).join(".local").join("bin").join(name);
        if local.exists() {
            return local;
        }
    }
    PathBuf::from(name)
}

fn execute_plan(plan: RoutePlan) -> (i32, Value) {
    match plan {
        RoutePlan::Help => {
            print_usage();
            (0, Value::Null)
        }
        RoutePlan::Version => (
            0,
            json!({
                "ok": true,
                "name": "nn",
                "version": VERSION,
            }),
        ),
        RoutePlan::CliFacadeCommand {
            domain,
            op,
            binary,
            args,
            stdin_payload,
        } => {
            let bin_path = resolve_facade_binary(binary);
            let output = if let Some(payload) = stdin_payload {
                match Command::new(&bin_path)
                    .args(&args)
                    .stdin(Stdio::piped())
                    .stdout(Stdio::piped())
                    .stderr(Stdio::piped())
                    .spawn()
                {
                    Ok(mut child) => {
                        if let Some(mut stdin_pipe) = child.stdin.take() {
                            if let Err(err) = stdin_pipe.write_all(payload.as_bytes()) {
                                drop(stdin_pipe);
                                if let Err(kill_err) = child.kill() {
                                    eprintln!("nn: failed to terminate child after stdin error: {kill_err}");
                                }
                                if let Err(wait_err) = child.wait() {
                                    eprintln!("nn: failed to reap child after stdin error: {wait_err}");
                                }
                                let router_err = RouterError::new(
                                    1,
                                    "FACADE_STDIN_ERROR",
                                    format!("failed to write stdin to `{}`: {err}", bin_path.display()),
                                )
                                .with_context(domain.as_str(), &op);
                                return (router_err.exit_code, router_err.to_envelope());
                            }
                        }
                        child.wait_with_output()
                    }
                    Err(e) => Err(e),
                }
            } else {
                Command::new(&bin_path)
                    .args(&args)
                    .stdin(Stdio::null())
                    .stdout(Stdio::piped())
                    .stderr(Stdio::piped())
                    .output()
            };
            match output {
                Ok(out) => {
                    let code = out.status.code().unwrap_or(1);
                    let stdout = String::from_utf8_lossy(&out.stdout);
                    let stderr = String::from_utf8_lossy(&out.stderr);
                    wrap_facade_response(domain, &op, code, &stdout, &stderr)
                }
                Err(e) => {
                    let err = RouterError::new(
                        1,
                        "FACADE_SPAWN_ERROR",
                        format!("failed to execute `{}`: {e}", bin_path.display()),
                    )
                    .with_context(domain.as_str(), &op);
                    (err.exit_code, err.to_envelope())
                }
            }
        }
        RoutePlan::DaemonUdsRequest {
            domain,
            op,
            socket_override,
            method,
            path,
            body,
            timeout_secs,
        } => {
            let socket = resolve_socket(socket_override.as_deref());
            match unix_http_request(
                &socket,
                method,
                &path,
                body.as_deref(),
                Duration::from_secs(timeout_secs),
            ) {
                Ok((status, resp_body)) => wrap_daemon_response(&domain, &op, status, &resp_body),
                Err(msg) => (
                    2,
                    json!({
                        "ok": false,
                        "domain": domain,
                        "op": op,
                        "transport": "daemon_uds",
                        "exitCode": 2,
                        "backendExitCode": Value::Null,
                        "httpStatus": Value::Null,
                        "epoch": Value::Null,
                        "data": Value::Null,
                        "errorCode": "DAEMON_UNREACHABLE",
                        "error": msg,
                    }),
                ),
            }
        }
        RoutePlan::SseStream { .. } | RoutePlan::McpServer { .. } => {
            let err = RouterError::new(4, "INTERNAL_DISPATCH", "stream/mcp handled directly");
            (err.exit_code, err.to_envelope())
        }
    }
}

fn run_mcp(socket_override: Option<&Path>) -> Result<(), String> {
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut out = stdout.lock();

    let tools = json!([
        {
            "name": "nn_call",
            "description": "Unified router for code (incl. git, diff-impact, struct, files, slice, ast, check, unused, locate-read, diagnose, batch), browser (incl. B1-B6 search, read, browse/feed_cruise, resume, chips, foundry, memory, behavior_report), cua/computer, and ai operations. First argument `domain` selects backend.",
            "inputSchema": {
                "type": "object",
                "required": ["domain", "op"],
                "properties": {
                    "domain": { "type": "string", "enum": ["code", "browser", "cua", "computer", "ai"] },
                    "op": { "type": "string" },
                    "params": { "type": "object" },
                    "expectedEpoch": { "type": "integer" }
                }
            }
        },
        {
            "name": "nn_reply",
            "description": "Deliver a callback message to a registered AI desktop session (Doubao/Gemini/Antigravity). nn-daemon handles session search, focus verification, state gating, and delivery confirmation.",
            "inputSchema": {
                "type": "object",
                "required": ["to", "message"],
                "properties": {
                    "to": { "type": "string" },
                    "message": { "type": "string" },
                    "waitIdleMs": { "type": "integer" },
                    "waitForReply": { "type": "boolean" },
                    "timeoutMs": { "type": "integer" },
                    "allowOverwriteDraft": { "type": "boolean" },
                    "expectedEpoch": { "type": "integer" }
                }
            }
        },
        {
            "name": "nn_status",
            "description": "Inspect nn-daemon health, permissions, monotonic epoch, watches, active model, 3-domain modular NNBIN v2 chip health (6 code + 4 browser + computer slot), and SQLite DB capacity watermarks.",
            "inputSchema": { "type": "object", "properties": {} }
        },
        {
            "name": "nn_state",
            "description": "Read cached world-state snapshot from nn-daemon (<1ms).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "domain": { "type": "string", "enum": ["cua", "computer", "code", "browser"] }
                }
            }
        },
        {
            "name": "nn_watch",
            "description": "Add, remove, or list event-driven watched targets on nn-daemon.",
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
                    "serverInfo": { "name": "nn", "version": VERSION }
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
                let plan_res = match name {
                    "nn_call" => parse_call_envelope(
                        &arguments.to_string(),
                        socket_override.map(Path::to_path_buf),
                    ),
                    "nn_reply" => {
                        let envelope = json!({
                            "domain": "ai",
                            "op": "deliver",
                            "params": arguments,
                            "expectedEpoch": arguments.get("expectedEpoch").cloned().unwrap_or(Value::Null),
                        });
                        parse_call_envelope(
                            &envelope.to_string(),
                            socket_override.map(Path::to_path_buf),
                        )
                    }
                    "nn_status" => Ok(RoutePlan::DaemonUdsRequest {
                        domain: "daemon".to_string(),
                        op: "status".to_string(),
                        socket_override: socket_override.map(Path::to_path_buf),
                        method: "GET",
                        path: "/health".to_string(),
                        body: None,
                        timeout_secs: 5,
                    }),
                    "nn_state" => {
                        let domain = arguments
                            .get("domain")
                            .and_then(|v| v.as_str())
                            .map(|s| s.trim().to_ascii_lowercase());
                        let path = match domain.as_deref() {
                            None | Some("") => "/v1/state".to_string(),
                            Some("computer") => "/v1/state/cua".to_string(),
                            Some(d @ ("cua" | "code" | "browser")) => format!("/v1/state/{d}"),
                            Some(other) => {
                                let err = RouterError::new(
                                    4,
                                    "UNKNOWN_DOMAIN",
                                    format!("unknown state domain `{other}`"),
                                );
                                let body = err.to_envelope().to_string();
                                let resp = json!({
                                    "jsonrpc": "2.0",
                                    "id": id,
                                    "result": {
                                        "content": [{ "type": "text", "text": body }],
                                        "isError": true
                                    }
                                });
                                writeln!(out, "{resp}").map_err(|e| e.to_string())?;
                                out.flush().map_err(|e| e.to_string())?;
                                continue;
                            }
                        };
                        Ok(RoutePlan::DaemonUdsRequest {
                            domain: domain
                                .map(|d| if d == "computer" { "cua".to_string() } else { d })
                                .unwrap_or_else(|| "daemon".to_string()),
                            op: "state".to_string(),
                            socket_override: socket_override.map(Path::to_path_buf),
                            method: "GET",
                            path,
                            body: None,
                            timeout_secs: 5,
                        })
                    }
                    "nn_watch" => {
                        let action = arguments
                            .get("action")
                            .and_then(|v| v.as_str())
                            .unwrap_or("list")
                            .to_string();
                        Ok(RoutePlan::DaemonUdsRequest {
                            domain: "daemon".to_string(),
                            op: format!("watch.{action}"),
                            socket_override: socket_override.map(Path::to_path_buf),
                            method: "POST",
                            path: "/v1/watch".to_string(),
                            body: Some(arguments.to_string()),
                            timeout_secs: 15,
                        })
                    }
                    other => Err(RouterError::new(
                        4,
                        "UNKNOWN_TOOL",
                        format!("unknown MCP tool `{other}`"),
                    )),
                };
                let (exit_code, env_val) = match plan_res {
                    Ok(plan) => execute_plan(plan),
                    Err(err) => (err.exit_code, err.to_envelope()),
                };
                json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": {
                        "content": [{ "type": "text", "text": env_val.to_string() }],
                        "isError": exit_code != 0
                    }
                })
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
    let args: Vec<String> = env::args().skip(1).collect();
    let plan = match parse_cli_invocation(&args) {
        Ok(p) => p,
        Err(err) => {
            println!("{}", err.to_envelope());
            process::exit(err.exit_code);
        }
    };

    match plan {
        RoutePlan::Help => {
            print_usage();
            process::exit(if args.is_empty() { 4 } else { 0 });
        }
        RoutePlan::SseStream {
            socket_override,
            since,
            domain,
        } => {
            let socket = resolve_socket(socket_override.as_deref());
            if let Err(msg) = unix_sse_tail(&socket, since, domain.as_deref(), &mut |line| {
                println!("{line}");
                io::stdout().flush().is_ok()
            }) {
                let env_val = json!({
                    "ok": false,
                    "domain": domain.unwrap_or_else(|| "daemon".to_string()),
                    "op": "events",
                    "transport": "daemon_uds",
                    "exitCode": 2,
                    "backendExitCode": Value::Null,
                    "httpStatus": Value::Null,
                    "epoch": Value::Null,
                    "data": Value::Null,
                    "errorCode": "DAEMON_UNREACHABLE",
                    "error": msg,
                });
                println!("{env_val}");
                process::exit(2);
            }
        }
        RoutePlan::McpServer { socket_override } => {
            if let Err(e) = run_mcp(socket_override.as_deref()) {
                eprintln!("nn mcp error: {e}");
                process::exit(1);
            }
        }
        other => {
            let (code, envelope) = execute_plan(other);
            println!("{envelope}");
            process::exit(code);
        }
    }
}
