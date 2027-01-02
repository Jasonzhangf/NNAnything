//! Pure `std` HTTP/1.1 + SSE server & fail-fast Unix Domain Socket client for `nn-daemon`.
//!
//! Security invariants:
//! - Unix socket created with mode `0600` (owner-only).
//! - Optional TCP HTTP listener strictly refuses any non-loopback host.
//! - Client helpers fail fast when socket is missing/stopped (NEVER spawn orphan daemons).

use crate::daemon::domain::DomainKind;
use crate::daemon::DaemonRuntime;
use serde_json::{json, Value};
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::io::AsRawFd;
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

const MAX_BODY_BYTES: usize = 16 * 1024 * 1024;
const SSE_HEARTBEAT_INTERVAL: Duration = Duration::from_secs(15);

pub struct DaemonServer {
    rt: Arc<DaemonRuntime>,
    socket_path: PathBuf,
    http_local_addr: Option<SocketAddr>,
    threads: Vec<JoinHandle<()>>,
}

impl DaemonServer {
    pub fn http_local_addr(&self) -> Option<SocketAddr> {
        self.http_local_addr
    }

    pub fn socket_path(&self) -> &Path {
        &self.socket_path
    }

    pub fn stop(mut self) {
        self.shutdown_inner();
    }

    fn shutdown_inner(&mut self) {
        self.rt.stop();
        // Wake blocking accept loops cleanly.
        let _ = UnixStream::connect(&self.socket_path);
        if let Some(addr) = self.http_local_addr {
            let _ = TcpStream::connect_timeout(&addr, Duration::from_millis(100));
        }
        for h in self.threads.drain(..) {
            let _ = h.join();
        }
        let _ = fs::remove_file(&self.socket_path);
    }
}

impl Drop for DaemonServer {
    fn drop(&mut self) {
        self.shutdown_inner();
    }
}

/// Validates that an optional `--http` bind address is strictly loopback.
pub fn validate_loopback_addr(raw: &str) -> Result<SocketAddr, String> {
    let addr: SocketAddr = raw
        .parse()
        .map_err(|e| format!("invalid --http address `{raw}`: {e}"))?;
    if !addr.ip().is_loopback() {
        return Err(format!(
            "REFUSED non-loopback --http address `{raw}`: nn-daemon only allows 127.0.0.1 or [::1]"
        ));
    }
    Ok(addr)
}

fn prepare_unix_listener(path: &Path) -> Result<UnixListener, String> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("create socket dir {}: {e}", parent.display()))?;
        }
    }
    if path.exists() {
        // Check whether another live daemon already owns this socket.
        if UnixStream::connect(path).is_ok() {
            return Err(format!(
                "nn-daemon is already listening on {}",
                path.display()
            ));
        }
        let _ = fs::remove_file(path);
    }
    let listener = UnixListener::bind(path)
        .map_err(|e| format!("bind unix socket {}: {e}", path.display()))?;
    fs::set_permissions(path, fs::Permissions::from_mode(0o600))
        .map_err(|e| format!("chmod 0600 {}: {e}", path.display()))?;
    Ok(listener)
}

pub fn start_server(rt: Arc<DaemonRuntime>) -> Result<DaemonServer, String> {
    let socket_path = rt.config.socket_path.clone();
    let unix_listener = prepare_unix_listener(&socket_path)?;

    let mut threads = Vec::new();
    let mut http_local_addr = None;

    if let Some(ref raw_http) = rt.config.http_addr {
        let addr = validate_loopback_addr(raw_http)?;
        let tcp_listener = TcpListener::bind(addr)
            .map_err(|e| format!("bind http {addr}: {e}"))?;
        http_local_addr = Some(tcp_listener.local_addr().map_err(|e| e.to_string())?);
        let rt_tcp = Arc::clone(&rt);
        let tcp_handle = thread::Builder::new()
            .name("nn-daemon-http".to_string())
            .spawn(move || accept_tcp_loop(tcp_listener, rt_tcp))
            .map_err(|e| format!("spawn http thread: {e}"))?;
        threads.push(tcp_handle);
    }

    let rt_unix = Arc::clone(&rt);
    let unix_handle = thread::Builder::new()
        .name("nn-daemon-unix".to_string())
        .spawn(move || accept_unix_loop(unix_listener, rt_unix))
        .map_err(|e| format!("spawn unix thread: {e}"))?;
    threads.push(unix_handle);

    Ok(DaemonServer {
        rt,
        socket_path,
        http_local_addr,
        threads,
    })
}

fn poll_readable(fd: std::os::unix::io::RawFd, timeout_ms: i32) -> i32 {
    let mut pfd = libc::pollfd {
        fd,
        events: libc::POLLIN,
        revents: 0,
    };
    // SAFETY: valid single stack pollfd passed to libc::poll.
    unsafe { libc::poll(&mut pfd, 1, timeout_ms) }
}

fn accept_unix_loop(listener: UnixListener, rt: Arc<DaemonRuntime>) {
    let fd = listener.as_raw_fd();
    while !rt.shutdown.load(Ordering::Acquire) {
        let ready = poll_readable(fd, 150);
        if ready <= 0 {
            continue;
        }
        if rt.shutdown.load(Ordering::Acquire) {
            break;
        }
        match listener.accept() {
            Ok((stream, _)) => {
                let _ = stream.set_read_timeout(Some(Duration::from_secs(30)));
                let _ = stream.set_write_timeout(Some(Duration::from_secs(30)));
                let rt_c = Arc::clone(&rt);
                thread::spawn(move || {
                    let _ = handle_connection(stream, rt_c);
                });
            }
            Err(_) => {
                if rt.shutdown.load(Ordering::Acquire) {
                    break;
                }
            }
        }
    }
}

fn accept_tcp_loop(listener: TcpListener, rt: Arc<DaemonRuntime>) {
    let fd = listener.as_raw_fd();
    while !rt.shutdown.load(Ordering::Acquire) {
        let ready = poll_readable(fd, 150);
        if ready <= 0 {
            continue;
        }
        if rt.shutdown.load(Ordering::Acquire) {
            break;
        }
        match listener.accept() {
            Ok((stream, peer)) => {
                if !peer.ip().is_loopback() {
                    continue;
                }
                let _ = stream.set_nodelay(true);
                let _ = stream.set_read_timeout(Some(Duration::from_secs(30)));
                let _ = stream.set_write_timeout(Some(Duration::from_secs(30)));
                let rt_c = Arc::clone(&rt);
                thread::spawn(move || {
                    let _ = handle_connection(stream, rt_c);
                });
            }
            Err(_) => {
                if rt.shutdown.load(Ordering::Acquire) {
                    break;
                }
            }
        }
    }
}

trait StreamClone: Read + Write + Send + 'static {
    fn try_clone_box(&self) -> std::io::Result<Box<dyn Read + Send>>;
}

impl StreamClone for UnixStream {
    fn try_clone_box(&self) -> std::io::Result<Box<dyn Read + Send>> {
        Ok(Box::new(self.try_clone()?))
    }
}

impl StreamClone for TcpStream {
    fn try_clone_box(&self) -> std::io::Result<Box<dyn Read + Send>> {
        Ok(Box::new(self.try_clone()?))
    }
}

fn reason_phrase(status: u16) -> &'static str {
    match status {
        200 => "OK",
        204 => "No Content",
        400 => "Bad Request",
        403 => "Forbidden",
        404 => "Not Found",
        409 => "Conflict",
        413 => "Payload Too Large",
        422 => "Unprocessable Entity",
        500 => "Internal Server Error",
        501 => "Not Implemented",
        503 => "Service Unavailable",
        _ => "OK",
    }
}

fn write_json_response<W: Write>(stream: &mut W, status: u16, body: &Value) {
    let payload = body.to_string();
    let header = format!(
        "HTTP/1.1 {} {}\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n",
        status,
        reason_phrase(status),
        payload.len(),
    );
    let _ = stream.write_all(header.as_bytes());
    let _ = stream.write_all(payload.as_bytes());
    let _ = stream.flush();
}

fn parse_query(raw: &str) -> Vec<(String, String)> {
    raw.split('&')
        .filter(|p| !p.is_empty())
        .map(|kv| match kv.split_once('=') {
            Some((k, v)) => (k.to_string(), v.to_string()),
            None => (kv.to_string(), String::new()),
        })
        .collect()
}

fn handle_connection<S: StreamClone>(mut stream: S, rt: Arc<DaemonRuntime>) -> std::io::Result<()> {
    let reader_raw = stream.try_clone_box()?;
    let mut reader = BufReader::new(reader_raw);

    let mut req_line = String::new();
    if reader.read_line(&mut req_line)? == 0 {
        return Ok(());
    }
    let parts: Vec<&str> = req_line.trim_end().split_whitespace().collect();
    if parts.len() < 2 {
        write_json_response(&mut stream, 400, &json!({"error": "bad_request"}));
        return Ok(());
    }
    let method = parts[0];
    let target = parts[1];
    let (path, query_raw) = target.split_once('?').unwrap_or((target, ""));
    let query = parse_query(query_raw);

    let mut content_length: usize = 0;
    loop {
        let mut hdr = String::new();
        if reader.read_line(&mut hdr)? == 0 {
            break;
        }
        let t = hdr.trim();
        if t.is_empty() {
            break;
        }
        if let Some((k, v)) = t.split_once(':') {
            if k.trim().eq_ignore_ascii_case("content-length") {
                content_length = v.trim().parse::<usize>().unwrap_or(0);
            }
        }
    }

    if content_length > MAX_BODY_BYTES {
        write_json_response(&mut stream, 413, &json!({"error": "body_too_large"}));
        return Ok(());
    }
    let mut body_bytes = vec![0u8; content_length];
    if content_length > 0 {
        if reader.read_exact(&mut body_bytes).is_err() {
            write_json_response(&mut stream, 400, &json!({"error": "incomplete_body"}));
            return Ok(());
        }
    }

    if method == "OPTIONS" {
        let resp = "HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n";
        let _ = stream.write_all(resp.as_bytes());
        let _ = stream.flush();
        return Ok(());
    }

    // SSE stream: GET /v1/events?since=<seq>&domain=<domain>
    if method == "GET" && path == "/v1/events" {
        let since_seq = query
            .iter()
            .find(|(k, _)| k == "since")
            .and_then(|(_, v)| v.parse::<u64>().ok())
            .unwrap_or(0);
        let domain_filter = query
            .iter()
            .find(|(k, _)| k == "domain")
            .and_then(|(_, v)| DomainKind::parse(v));
        return serve_sse(&mut stream, &rt, since_seq, domain_filter);
    }

    if method == "GET" && path == "/health" {
        write_json_response(&mut stream, 200, &rt.health());
        return Ok(());
    }
    if method == "GET" && path == "/v1/state" {
        let mut payload = rt.world.cached_all_state();
        let node_health = crate::daemon::node_health::inspect_node_health(&rt.config.data_dir);
        if let Some(obj) = payload.as_object_mut() {
            obj.insert("modularChips".to_string(), node_health["modularChips"].clone());
            obj.insert("sqliteCapacity".to_string(), node_health["sqliteCapacity"].clone());
        }
        write_json_response(&mut stream, 200, &payload);
        return Ok(());
    }
    if method == "GET" && path.starts_with("/v1/state/") {
        let raw_domain = &path["/v1/state/".len()..];
        match DomainKind::parse(raw_domain) {
            Some(d) => write_json_response(&mut stream, 200, &rt.world.cached_domain_state(d)),
            None => write_json_response(
                &mut stream,
                404,
                &json!({"error": format!("unknown_domain:{raw_domain}")}),
            ),
        }
        return Ok(());
    }
    if method == "GET" && path == "/v1/watches" {
        write_json_response(
            &mut stream,
            200,
            &json!({"ok": true, "watches": rt.world.list_watches(None)}),
        );
        return Ok(());
    }

    // Parse JSON body for POST endpoints.
    let body_json: Value = if body_bytes.is_empty() {
        json!({})
    } else {
        match serde_json::from_slice(&body_bytes) {
            Ok(v) => v,
            Err(e) => {
                write_json_response(
                    &mut stream,
                    400,
                    &json!({"error": "invalid_json", "message": e.to_string()}),
                );
                return Ok(());
            }
        }
    };

    let (status, resp) = match (method, path) {
        ("POST", "/v1/watch") => rt.handle_watch(&body_json),
        ("POST", "/v1/act") => rt.execute_act(&body_json),
        ("POST", "/v2/decide") => rt.flywheel.decide(&body_json),
        ("POST", "/v2/sample") => rt.flywheel.record_sample(&body_json),
        ("POST", "/v2/train") => rt.flywheel.train(&body_json),
        _ => (404, json!({"error": "not_found", "path": path})),
    };
    write_json_response(&mut stream, status, &resp);
    Ok(())
}

fn write_sse_event<W: Write>(stream: &mut W, seq: u64, kind: &str, data: &Value) -> std::io::Result<()> {
    let chunk = format!(
        "id: {seq}\nevent: {kind}\ndata: {data}\n\n",
        data = data.to_string()
    );
    stream.write_all(chunk.as_bytes())?;
    stream.flush()
}

fn serve_sse<W: Write>(
    stream: &mut W,
    rt: &DaemonRuntime,
    since_seq: u64,
    domain_filter: Option<DomainKind>,
) -> std::io::Result<()> {
    let header = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream; charset=utf-8\r\nCache-Control: no-cache\r\nConnection: keep-alive\r\nX-Accel-Buffering: no\r\n\r\n: connected\n\n";
    stream.write_all(header.as_bytes())?;
    stream.flush()?;

    // Subscribe BEFORE replaying so no events are lost in the gap.
    let rx = rt.bus.subscribe();
    let mut last_seq = since_seq;
    for ev in rt.bus.replay_since(since_seq, domain_filter) {
        last_seq = last_seq.max(ev.seq);
        let data = serde_json::to_value(&ev).unwrap_or_else(|_| json!({}));
        write_sse_event(stream, ev.seq, &ev.kind, &data)?;
    }

    let mut last_ping = Instant::now();
    while !rt.shutdown.load(Ordering::Acquire) {
        match rx.recv_timeout(Duration::from_millis(250)) {
            Ok(ev) => {
                if ev.seq <= last_seq {
                    continue;
                }
                if domain_filter.is_some_and(|d| d != ev.domain) {
                    continue;
                }
                last_seq = ev.seq;
                let data = serde_json::to_value(&ev).unwrap_or_else(|_| json!({}));
                if write_sse_event(stream, ev.seq, &ev.kind, &data).is_err() {
                    break;
                }
                last_ping = Instant::now();
            }
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                if last_ping.elapsed() >= SSE_HEARTBEAT_INTERVAL {
                    if stream.write_all(b": keepalive\n\n").is_err() || stream.flush().is_err() {
                        break;
                    }
                    last_ping = Instant::now();
                }
            }
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
        }
    }
    Ok(())
}

/// Formats the canonical fail-fast message when `nn-daemon` is not running.
pub fn daemon_unavailable_msg(socket: &Path, cause: &str) -> String {
    format!(
        "nn-daemon is not running at {} ({cause}). Start it explicitly with:\n  nn-daemon serve --socket {}",
        socket.display(),
        socket.display()
    )
}

/// Sends one HTTP/1.1 request over the Unix Domain Socket. Fails fast if socket is absent.
pub fn unix_http_request(
    socket: &Path,
    method: &str,
    target: &str,
    body: Option<&str>,
    timeout: Duration,
) -> Result<(u16, String), String> {
    if !socket.exists() {
        return Err(daemon_unavailable_msg(socket, "socket missing"));
    }
    let mut stream = UnixStream::connect(socket)
        .map_err(|e| daemon_unavailable_msg(socket, &e.to_string()))?;
    let _ = stream.set_read_timeout(Some(timeout));
    let _ = stream.set_write_timeout(Some(timeout));

    let body_bytes = body.unwrap_or("").as_bytes();
    let req = format!(
        "{method} {target} HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        body_bytes.len()
    );
    stream
        .write_all(req.as_bytes())
        .map_err(|e| format!("write request: {e}"))?;
    if !body_bytes.is_empty() {
        stream
            .write_all(body_bytes)
            .map_err(|e| format!("write body: {e}"))?;
    }
    stream.flush().map_err(|e| format!("flush: {e}"))?;

    let mut raw = Vec::new();
    stream
        .read_to_end(&mut raw)
        .map_err(|e| format!("read response: {e}"))?;
    let raw_str = String::from_utf8_lossy(&raw);
    let (hdr, resp_body) = raw_str
        .split_once("\r\n\r\n")
        .ok_or_else(|| "invalid HTTP response from nn-daemon".to_string())?;
    let status = hdr
        .lines()
        .next()
        .and_then(|l| l.split_whitespace().nth(1))
        .and_then(|s| s.parse::<u16>().ok())
        .ok_or_else(|| "missing HTTP status code from nn-daemon".to_string())?;
    Ok((status, resp_body.to_string()))
}

/// Streams SSE chunks from `/v1/events` over Unix Domain Socket until `on_line` returns `false`.
pub fn unix_sse_tail(
    socket: &Path,
    since: u64,
    domain: Option<&str>,
    on_line: &mut dyn FnMut(&str) -> bool,
) -> Result<(), String> {
    if !socket.exists() {
        return Err(daemon_unavailable_msg(socket, "socket missing"));
    }
    let mut stream = UnixStream::connect(socket)
        .map_err(|e| daemon_unavailable_msg(socket, &e.to_string()))?;
    let mut target = format!("/v1/events?since={since}");
    if let Some(d) = domain {
        target.push_str("&domain=");
        target.push_str(d);
    }
    let req = format!("GET {target} HTTP/1.1\r\nHost: localhost\r\nAccept: text/event-stream\r\nConnection: keep-alive\r\n\r\n");
    stream
        .write_all(req.as_bytes())
        .map_err(|e| format!("write SSE request: {e}"))?;
    stream.flush().map_err(|e| format!("flush SSE: {e}"))?;

    let mut reader = BufReader::new(stream);
    // Skip HTTP headers.
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line).map_err(|e| e.to_string())? == 0 {
            return Err("SSE connection closed before headers".to_string());
        }
        if line.trim().is_empty() {
            break;
        }
    }
    loop {
        let mut line = String::new();
        match reader.read_line(&mut line) {
            Ok(0) => break,
            Ok(_) => {
                if !on_line(line.trim_end_matches(&['\r', '\n'][..])) {
                    break;
                }
            }
            Err(e) => return Err(format!("SSE read error: {e}")),
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn loopback_validator_rejects_non_loopback_hosts() {
        assert!(validate_loopback_addr("127.0.0.1:0").is_ok());
        assert!(validate_loopback_addr("[::1]:17895").is_ok());
        assert!(validate_loopback_addr("0.0.0.0:17895").is_err());
        assert!(validate_loopback_addr("192.168.1.5:17895").is_err());
    }

    #[test]
    fn client_fails_fast_when_socket_absent() {
        let missing = PathBuf::from("/tmp/nn-daemon-definitely-missing-socket.sock");
        let err = unix_http_request(&missing, "GET", "/health", None, Duration::from_secs(1))
            .unwrap_err();
        assert!(err.contains("nn-daemon is not running"));
        assert!(err.contains("nn-daemon serve"));
    }
}
