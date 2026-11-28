use std::env;
use std::fs::File;
use std::io::{self, BufRead, BufWriter, Read, Write};
use std::process;

const MAGIC: &[u8; 8] = b"NNBIN001";
const FORMAT_VERSION: u32 = 1;
const HEADER_BYTES: usize = 28;
const INPUT_DIM: usize = 64;
const HIDDEN_DIM: usize = 64;
const TOTAL_FLOATS: usize = 64 * 64 + 64 + 64 * 64 + 64 + 64 + 1; // 8385

struct Model {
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

fn load_model(path: &str) -> Result<Model, String> {
    let mut file = File::open(path).map_err(|e| format!("failed to open {}: {}", path, e))?;
    let mut buf = Vec::new();
    file.read_to_end(&mut buf)
        .map_err(|e| format!("failed to read {}: {}", path, e))?;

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

    Ok(Model {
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

fn handle_line(m: &Model, line: &str, out: &mut BufWriter<io::StdoutLock<'_>>) -> Result<(), ()> {
    let bytes = line.as_bytes();
    if let Some(idx) = line.find("\"inputs\"") {
        let mut pos = match line[idx..].find('[') {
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
        write!(out, "{{\"scores\":[").map_err(|_| ())?;
        for (i, s) in scores.iter().enumerate() {
            if i > 0 {
                write!(out, ",").map_err(|_| ())?;
            }
            write!(out, "{:.17}", s).map_err(|_| ())?;
        }
        writeln!(out, "]}}").map_err(|_| ())?;
        out.flush().map_err(|_| ())?;
        return Ok(());
    }

    if let Some(idx) = line.find("\"input\"") {
        let mut pos = idx;
        let vec = parse_number_array(bytes, &mut pos)?;
        if vec.len() != INPUT_DIM {
            return Err(());
        }
        let score = forward_one(m, &vec);
        writeln!(out, "{{\"score\":{:.17}}}", score).map_err(|_| ())?;
        out.flush().map_err(|_| ())?;
        return Ok(());
    }

    Err(())
}

fn main() {
    let args: Vec<String> = env::args().collect();
    if args.len() < 3 {
        eprintln!("Usage: nn-infer (--info|--model|--serve) <model.nnbin>");
        process::exit(1);
    }
    let mode = &args[1];
    let model_path = &args[2];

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
            if handle_line(&model, &line, &mut out).is_err() {
                let _ = writeln!(out, "{{\"error\":\"invalid_input_json\"}}");
                let _ = out.flush();
                if mode == "--model" {
                    process::exit(3);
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
