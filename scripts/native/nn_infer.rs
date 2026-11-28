mod json;
mod preprocess;

use std::collections::HashMap;
use std::env;
use std::fs::{self, File};
use std::io::{self, BufRead, BufReader, BufWriter, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::Path;
use std::process;
use std::sync::Arc;
use std::thread;

const MAGIC: &[u8; 8] = b"NNBIN001";
const FORMAT_VERSION: u32 = 1;
const HEADER_BYTES: usize = 28;
const INPUT_DIM: usize = 64;
const HIDDEN_DIM: usize = 64;
const TOTAL_FLOATS: usize = 64 * 64 + 64 + 64 * 64 + 64 + 64 + 1; // 8385

struct Model {
    name: String,
    encoder_version: String,
    input_dim: u32,
    hidden_dim: u32,
    output_dim: u32,
    metadata_json: String,
    w1: Vec<f64>,
    b1: Vec<f64>,
    w2: Vec<f64>,
    b2: Vec<f64>,
    wout: Vec<f64>,
    bout: f64,
}

fn read_u32_le(buf: &[u8], off: usize) -> u32 {
    u32::from_le_bytes([buf[off], buf[off + 1], buf[off + 2], buf[off + 3]])
}

fn read_f64_slice(buf: &[u8], off: &mut usize, count: usize) -> Vec<f64> {
    let mut out = Vec::with_capacity(count);
    for _ in 0..count {
        let end = *off + 8;
        let bytes: [u8; 8] = buf[*off..end].try_into().expect("slice length 8");
        out.push(f64::from_le_bytes(bytes));
        *off = end;
    }
    out
}

fn load_model(path: &Path) -> Result<Model, String> {
    let mut file = File::open(path).map_err(|e| format!("failed to open {}: {}", path.display(), e))?;
    let mut buf = Vec::new();
    file.read_to_end(&mut buf)
        .map_err(|e| format!("failed to read {}: {}", path.display(), e))?;

    if buf.len() < HEADER_BYTES {
        return Err("binary model smaller than header".to_string());
    }
    if &buf[0..8] != MAGIC {
        return Err("invalid NNBIN magic".to_string());
    }
    let fmt = read_u32_le(&buf, 8);
    if fmt != FORMAT_VERSION {
        return Err(format!("unsupported NNBIN format version: {}", fmt));
    }
    let input_dim = read_u32_le(&buf, 12);
    let hidden_dim = read_u32_le(&buf, 16);
    let output_dim = read_u32_le(&buf, 20);
    if input_dim as usize != INPUT_DIM || hidden_dim as usize != HIDDEN_DIM || output_dim != 1 {
        return Err("unsupported model dimensions".to_string());
    }
    let meta_len = read_u32_le(&buf, 24) as usize;
    let expected_total = HEADER_BYTES + meta_len + TOTAL_FLOATS * 8;
    if buf.len() != expected_total {
        return Err(format!(
            "binary model byte size mismatch: expected {}, got {}",
            expected_total,
            buf.len()
        ));
    }
    let metadata_json = String::from_utf8(buf[HEADER_BYTES..HEADER_BYTES + meta_len].to_vec())
        .map_err(|e| format!("invalid metadata utf-8: {}", e))?;

    let mut off = HEADER_BYTES + meta_len;
    let w1 = read_f64_slice(&buf, &mut off, HIDDEN_DIM * INPUT_DIM);
    let b1 = read_f64_slice(&buf, &mut off, HIDDEN_DIM);
    let w2 = read_f64_slice(&buf, &mut off, HIDDEN_DIM * HIDDEN_DIM);
    let b2 = read_f64_slice(&buf, &mut off, HIDDEN_DIM);
    let wout = read_f64_slice(&buf, &mut off, HIDDEN_DIM);
    let bout = read_f64_slice(&buf, &mut off, 1)[0];

    let stem = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("model")
        .to_string();
    let encoder_version = json::parse_json(&metadata_json)
        .ok()
        .and_then(|v| v.field_str("encoderVersion").map(|s| s.to_string()))
        .unwrap_or_default();

    Ok(Model {
        name: stem,
        encoder_version,
        input_dim,
        hidden_dim,
        output_dim,
        metadata_json,
        w1,
        b1,
        w2,
        b2,
        wout,
        bout,
    })
}

fn forward_one(m: &Model, x: &[f64]) -> f64 {
    let mut h1 = [0.0f64; HIDDEN_DIM];
    let mut h2 = [0.0f64; HIDDEN_DIM];

    for i in 0..HIDDEN_DIM {
        let mut sum = m.b1[i];
        let row = &m.w1[i * INPUT_DIM..(i + 1) * INPUT_DIM];
        for j in 0..INPUT_DIM {
            sum += row[j] * x[j];
        }
        h1[i] = if sum > 0.0 { sum } else { 0.0 };
    }

    for i in 0..HIDDEN_DIM {
        let mut sum = m.b2[i];
        let row = &m.w2[i * HIDDEN_DIM..(i + 1) * HIDDEN_DIM];
        for j in 0..HIDDEN_DIM {
            sum += row[j] * h1[j];
        }
        h2[i] = if sum > 0.0 { sum } else { 0.0 };
    }

    let mut out = m.bout;
    for i in 0..HIDDEN_DIM {
        out += m.wout[i] * h2[i];
    }
    out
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
            if vec.len() != INPUT_DIM {
                return Err(());
            }
            scores.push(forward_one(m, &vec));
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
        if vec.len() != INPUT_DIM {
            return Err(());
        }
        let score = forward_one(m, &vec);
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
                    k, m.input_dim, m.hidden_dim, m.output_dim, m.metadata_json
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
        match preprocess::adaptive_decide(&model.encoder_version, &parsed, &|vec| forward_one(model, vec)) {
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

fn main() {
    let args: Vec<String> = env::args().collect();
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
            FORMAT_VERSION, model.input_dim, model.hidden_dim, model.output_dim, model.metadata_json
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
