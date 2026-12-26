use nn_native::json;
mod preprocess;

use std::collections::HashMap;
use std::env;
use std::fs;
use std::io::{self, BufRead, BufReader, BufWriter, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::Path;
use std::process;
use std::sync::Arc;
use std::thread;

use nn_native::nnbin::{decode_nnbin, forward_mlp64, HIDDEN_DIM, INPUT_DIM, OUTPUT_DIM};

struct Model {
    name: String,
    weights: nn_native::nnbin::Model,
    metadata_json: String,
}

fn load_model(path: &Path) -> Result<Model, String> {
    let bytes = fs::read(path).map_err(|e| format!("failed to read {}: {e}", path.display()))?;
    let (weights, metadata) = decode_nnbin(&bytes)?;
    Ok(Model {
        name: path.file_stem().and_then(|s| s.to_str()).ok_or("invalid model filename")?.into(),
        weights,
        metadata_json: metadata.into(),
    })
}

fn parse_number_array(bytes: &[u8], pos: &mut usize) -> Result<Vec<f64>, ()> {
    while *pos < bytes.len() && bytes[*pos] != b'[' {
        *pos += 1;
    }
    if *pos >= bytes.len() {
        return Err(());
    }
    *pos += 1;
    let mut vec = Vec::with_capacity(INPUT_DIM);
    while *pos < bytes.len() {
        while *pos < bytes.len() && matches!(bytes[*pos], b' ' | b'\t' | b',' | b'\r' | b'\n') {
            *pos += 1;
        }
        if *pos < bytes.len() && bytes[*pos] == b']' {
            *pos += 1;
            return Ok(vec);
        }
        let start = *pos;
        while *pos < bytes.len() && !matches!(bytes[*pos], b',' | b']' | b' ' | b'\t' | b'\r' | b'\n') {
            *pos += 1;
        }
        if *pos == start {
            return Err(());
        }
        let token = std::str::from_utf8(&bytes[start..*pos]).map_err(|_| ())?;
        let val = token.parse::<f64>().map_err(|_| ())?;
        vec.push(val);
    }
    Err(())
}

fn infer_json(m: &Model, body: &str) -> Result<String, ()> {
    let bytes = body.as_bytes();
    if let Some(idx) = body.find("\"inputs\"") {
        let mut pos = match body[idx..].find('[') {
            Some(p) => idx + p + 1,
            None => return Err(()),
        };
        let mut scores = Vec::new();
        while pos < bytes.len() {
            while pos < bytes.len() && matches!(bytes[pos], b' ' | b'\t' | b',' | b'\r' | b'\n') {
                pos += 1;
            }
            if pos < bytes.len() && bytes[pos] == b']' {
                break;
            }
            let vec = parse_number_array(bytes, &mut pos)?;
            scores.push(forward_mlp64(&m.weights, vec.as_slice().try_into().map_err(|_| ())?));
        }
        let mut out = String::from("{\"scores\":[");
        for (i, s) in scores.iter().enumerate() {
            if i > 0 {
                out.push(',');
            }
            out.push_str(&format!("{:.17}", s));
        }
        out.push_str("]}");
        return Ok(out);
    }

    if let Some(idx) = body.find("\"input\"") {
        let mut pos = idx;
        let vec = parse_number_array(bytes, &mut pos)?;
        let score = forward_mlp64(&m.weights, vec.as_slice().try_into().map_err(|_| ())?);
        return Ok(format!("{{\"score\":{:.17}}}", score));
    }

    Err(())
}

fn write_http_response(stream: &mut TcpStream, status: &str, body: &str) {
    let resp = format!(
        "HTTP/1.1 {}\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        status,
        body.len(),
        body
    );
    let _ = stream.write_all(resp.as_bytes());
    let _ = stream.flush();
}

fn handle_http_connection(mut stream: TcpStream, registry: Arc<HashMap<String, Arc<Model>>>) {
    let mut reader = BufReader::new(match stream.try_clone() {
        Ok(s) => s,
        Err(_) => return,
    });

    let mut request_line = String::new();
    if reader.read_line(&mut request_line).unwrap_or(0) == 0 {
        return;
    }
    let parts: Vec<&str> = request_line.trim_end().split_whitespace().collect();
    if parts.len() < 2 {
        write_http_response(&mut stream, "400 Bad Request", "{\"error\":\"bad_request\"}");
        return;
    }
    let method = parts[0];
    let path = parts[1].split('?').next().unwrap_or(parts[1]);

    let mut content_length: usize = 0;
    loop {
        let mut hdr = String::new();
        if reader.read_line(&mut hdr).unwrap_or(0) == 0 {
            break;
        }
        let trimmed = hdr.trim();
        if trimmed.is_empty() {
            break;
        }
        if let Some((k, v)) = trimmed.split_once(':') {
            if k.trim().eq_ignore_ascii_case("content-length") {
                content_length = v.trim().parse::<usize>().unwrap_or(0);
            }
        }
    }

    let mut body_buf = vec![0u8; content_length];
    if content_length > 0 && reader.read_exact(&mut body_buf).is_err() {
        write_http_response(&mut stream, "400 Bad Request", "{\"error\":\"incomplete_body\"}");
        return;
    }
    let body_str = String::from_utf8_lossy(&body_buf);

    if method == "GET" && path == "/health" {
        let mut names: Vec<&str> = registry.keys().map(|s| s.as_str()).collect();
        names.sort_unstable();
        let list = names.iter().map(|n| format!("\"{}\"", n)).collect::<Vec<_>>().join(",");
        write_http_response(&mut stream, "200 OK", &format!("{{\"status\":\"ok\",\"models\":[{}]}}", list));
        return;
    }

    if method == "GET" && path == "/v1/models" {
        let mut entries: Vec<(&String, &Arc<Model>)> = registry.iter().collect();
        entries.sort_by(|a, b| a.0.cmp(b.0));
        let items = entries
            .iter()
            .map(|(k, m)| {
                format!(
                    "{{\"name\":\"{}\",\"inputDim\":{},\"hiddenDim\":{},\"outputDim\":{},\"metadata\":{}}}",
                    k, INPUT_DIM, HIDDEN_DIM, OUTPUT_DIM, m.metadata_json
                )
            })
            .collect::<Vec<_>>()
            .join(",");
        write_http_response(&mut stream, "200 OK", &format!("{{\"models\":[{}]}}", items));
        return;
    }

    if method == "POST" && path.starts_with("/v1/models/") && path.ends_with("/decide") {
        let model_name = &path["/v1/models/".len()..path.len() - "/decide".len()];
        let model = match registry.get(model_name) {
            Some(m) => m,
            None => {
                write_http_response(&mut stream, "404 Not Found", "{\"error\":\"model_not_found\"}");
                return;
            }
        };
        let parsed = match json::parse_json(&body_str) {
            Ok(v) => v,
            Err(()) => {
                write_http_response(&mut stream, "400 Bad Request", "{\"error\":\"invalid_json\"}");
                return;
            }
        };
        match preprocess::adaptive_decide(&model.weights.encoder_version, &parsed, &|vec| forward_mlp64(&model.weights, vec)) {
            Ok(res) => write_http_response(&mut stream, "200 OK", &res),
            Err(code) => write_http_response(&mut stream, "400 Bad Request", &format!("{{\"error\":\"{}\"}}", code)),
        }
        return;
    }

    if method == "POST" && path.starts_with("/v1/models/") && path.ends_with("/infer") {
        let model_name = &path["/v1/models/".len()..path.len() - "/infer".len()];
        let model = match registry.get(model_name) {
            Some(m) => m,
            None => {
                write_http_response(&mut stream, "404 Not Found", "{\"error\":\"model_not_found\"}");
                return;
            }
        };
        match infer_json(model, &body_str) {
            Ok(res) => write_http_response(&mut stream, "200 OK", &res),
            Err(()) => write_http_response(&mut stream, "400 Bad Request", "{\"error\":\"invalid_input_json\"}"),
        }
        return;
    }

    write_http_response(&mut stream, "404 Not Found", "{\"error\":\"not_found\"}");
}

fn load_models_into_registry(target: &str) -> Result<HashMap<String, Arc<Model>>, String> {
    let p = Path::new(target);
    let mut map = HashMap::new();
    if p.is_dir() {
        let entries = fs::read_dir(p).map_err(|e| format!("failed to read dir {}: {}", target, e))?;
        for entry in entries {
            let entry = entry.map_err(|e| format!("dir entry error: {}", e))?;
            let path = entry.path();
            if path.extension().and_then(|s| s.to_str()) == Some("nnbin") {
                let model = Arc::new(load_model(&path)?);
                map.insert(model.name.clone(), model);
            }
        }
    } else {
        let model = Arc::new(load_model(p)?);
        map.insert(model.name.clone(), model);
    }
    if map.is_empty() {
        return Err(format!("no .nnbin models found at {}", target));
    }
    Ok(map)
}

fn run_train_entry(args: &[String]) -> Result<String, (i32, String)> {
    let mut mode = None;
    let mut request_path = None;
    let mut iter = args.iter();
    while let Some(arg) = iter.next() {
        match arg.as_str() {
            "--mode" => mode = iter.next().cloned(),
            other => {
                if request_path.is_some() { return Err((2, "UNEXPECTED_ARGUMENT".into())); }
                request_path = Some(other.to_string());
            }
        }
    }
    let mode = mode.ok_or((2, "MISSING_MODE".to_string()))?;
    if !["trainer", "calibrator", "evaluator"].contains(&mode.as_str()) {
        return Err((2, "UNKNOWN_MODE".into()));
    }
    let request_path = request_path.ok_or((2, "MISSING_REQUEST_PATH".to_string()))?;
    let bytes = fs::read(&request_path).map_err(|e| (2, format!("REQUEST_READ_FAILED: {e}")))?;
    let request: serde_json::Value = serde_json::from_slice(&bytes).map_err(|e| (2, format!("INVALID_REQUEST_JSON: {e}")))?;
    let models = if mode == "trainer" {
        let parent = nn_native::nnbin::parse_nnbin_bytes(
            &fs::read(request["base_model_path"].as_str().ok_or((2, "MISSING_OR_INVALID_base_model_path".to_string()))?)
                .map_err(|e| (2, format!("MODEL_READ_FAILED: {e}")))?,
        ).map_err(|e| (2, e))?;
        Some((parent.clone(), parent))
    } else {
        None
    };
    let receipt = nn_native::train_entry::run(&mode, request, models.as_ref().map(|(p, c)| (p, c)))
        .map_err(|e| (2, e))?;
    let mut receipt = receipt;
    receipt["argv"] = serde_json::json!(std::env::args().collect::<Vec<_>>());
    receipt["request_sha256"] = serde_json::json!(nn_native::sha256::sha256_hex(&bytes));
    serde_json::to_string(&receipt).map_err(|e| (2, e.to_string()))
}

fn main() {
    let args: Vec<String> = env::args().collect();
    if args.get(1).is_some_and(|arg| arg == "train-entry") {
        let command = run_train_entry(&args[2..]);
        match command {
            Ok(report) => { println!("{report}"); }
            Err((code, error)) => {
                eprintln!("{}", serde_json::json!({"error":error,"code":code,"adoption":"not_applied"}));
                process::exit(2);
            }
        }
        return;
    }
    if args.len() < 3 {
        eprintln!("Usage:\n  nn-infer --info <model.nnbin>\n  nn-infer --model <model.nnbin>\n  nn-infer --http <host:port> <models-dir|model.nnbin>");
        process::exit(1);
    }
    let mode = &args[1];

    if mode == "--http" {
        if args.len() < 4 {
            eprintln!("Usage: nn-infer --http <host:port> <models-dir|model.nnbin>");
            process::exit(1);
        }
        let bind_addr = &args[2];
        let target = &args[3];
        let registry = match load_models_into_registry(target) {
            Ok(r) => Arc::new(r),
            Err(err) => {
                eprintln!("{}", err);
                process::exit(2);
            }
        };
        let listener = match TcpListener::bind(bind_addr) {
            Ok(l) => l,
            Err(err) => {
                eprintln!("failed to bind {}: {}", bind_addr, err);
                process::exit(2);
            }
        };
        let local_addr = listener.local_addr().expect("local_addr");
        println!("LISTENING http://{}", local_addr);
        let _ = io::stdout().flush();

        for stream in listener.incoming() {
            match stream {
                Ok(s) => {
                    let reg = Arc::clone(&registry);
                    thread::spawn(move || handle_http_connection(s, reg));
                }
                Err(_) => break,
            }
        }
        return;
    }

    let model_path = Path::new(&args[2]);
    let model = match load_model(model_path) {
        Ok(m) => m,
        Err(err) => {
            eprintln!("{}", err);
            process::exit(2);
        }
    };

    if mode == "--info" {
        println!(
            "{{\"formatVersion\":{},\"inputDim\":{},\"hiddenDim\":{},\"outputDim\":{},\"metadata\":{}}}",
            model.weights.format_version, INPUT_DIM, HIDDEN_DIM, OUTPUT_DIM, model.metadata_json
        );
        return;
    }

    if mode == "--model" || mode == "--serve" {
        let stdin = io::stdin();
        let stdout = io::stdout();
        let mut out = BufWriter::new(stdout.lock());
        for line_res in stdin.lock().lines() {
            let line = match line_res {
                Ok(l) => l,
                Err(_) => break,
            };
            if line.trim().is_empty() {
                continue;
            }
            match infer_json(&model, &line) {
                Ok(res) => {
                    let _ = writeln!(out, "{}", res);
                    let _ = out.flush();
                }
                Err(()) => {
                    let _ = writeln!(out, "{{\"error\":\"invalid_input_json\"}}");
                    let _ = out.flush();
                    if mode == "--model" {
                        process::exit(3);
                    }
                }
            }
            if mode == "--model" {
                break;
            }
        }
        return;
    }

    eprintln!("Unknown mode: {}", mode);
    process::exit(1);
}
