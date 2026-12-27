use std::{
    env, fs,
    path::{Path, PathBuf},
    process::Command,
};
#[allow(dead_code)]
mod sha256;
const APPROVED: &str = "6eb3be643754917d4ab808e577c55acde404d73d51dd3377237e7f5f749b56aa";
fn git(args: &[&str]) -> Option<String> {
    let out = Command::new("git").args(args).output().ok()?;
    out.status
        .success()
        .then(|| String::from_utf8_lossy(&out.stdout).trim().to_owned())
}
fn baseline(out: &Path) -> Result<String, String> {
    let path = env::var_os("NN_BROWSER_EMBED_MODEL")
        .map(PathBuf::from)
        .or_else(|| {
            env::var_os("HOME")
                .map(|h| PathBuf::from(h).join(".nn-node/models/nn-browser-policy.nnbin"))
        })
        .ok_or("missing baseline path")?;
    println!("cargo:rerun-if-changed={}", path.display());
    let b = fs::read(&path).map_err(|e| format!("{}: {e}", path.display()))?;
    if b.len() < 28 || &b[..8] != b"NNBIN001" {
        return Err("invalid NNBIN001 header".into());
    }
    let word = |i: usize| u32::from_le_bytes(b[i..i + 4].try_into().unwrap());
    if [word(8), word(12), word(16), word(20)] != [1, 64, 64, 1]
        || b.len() != 28 + word(24) as usize + 8385 * 8
    {
        return Err("invalid browser model dimensions/version/length".into());
    }
    // The approved digest covers metadata (including adoption) and every tensor.
    if sha256::sha256_hex(&b) != APPROVED {
        return Err("expected approved applied nn-browser SHA256".into());
    }
    fs::write(out.join("browser.nnbin"), b).map_err(|e| e.to_string())?;
    Ok(r#"include_bytes!(concat!(env!("OUT_DIR"),"/browser.nnbin"))"#.into())
}
fn main() {
    for name in ["HOME", "NN_BROWSER_EMBED_MODEL"] {
        println!("cargo:rerun-if-env-changed={name}")
    }
    for rev in [Some("HEAD".into()), git(&["symbolic-ref", "-q", "HEAD"])]
        .into_iter()
        .flatten()
    {
        if let Some(p) = git(&["rev-parse", "--git-path", &rev]) {
            println!("cargo:rerun-if-changed={p}")
        }
    }
    println!("cargo:rerun-if-changed=sha256.rs");
    println!(
        "cargo:rustc-env=BUILD_GIT_SHA={}",
        git(&["rev-parse", "--short", "HEAD"])
            .as_deref()
            .unwrap_or("unknown")
    );
    let out = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    // Only the browser target includes this expression.
    let expr = baseline(&out).unwrap_or_else(|e| format!("compile_error!({e:?})"));
    fs::write(out.join("browser_model.rs"), expr).unwrap();
}
