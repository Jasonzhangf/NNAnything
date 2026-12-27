#[allow(dead_code)]
mod sha256;
use std::{env, fs, path::PathBuf, process::Command};

// The approved byte identity pins the entire header, metadata (including
// local_default adoption), tensors and weights. Never accept a different profile.
const APPROVED: &str = "e1ced698832662bfdfea9e1943dce2b20e7c39cac247a19e4eebb29652eca32d";
fn main() {
    println!("cargo:rerun-if-env-changed=NN_CODE_EMBED_MODEL");
    let source = env::var_os("NN_CODE_EMBED_MODEL")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("/Users/fanzhang/.nn-node/models/nn-code-policy.nnbin"));
    println!("cargo:rerun-if-changed={}", source.display());
    let bytes = fs::read(source).expect("NN_CODE_EMBED_MODEL unreadable");
    assert!(bytes.starts_with(b"NNBIN001"), "invalid NNBIN magic");
    assert_eq!(
        sha256::sha256_hex(&bytes),
        APPROVED,
        "unapproved nn-code model: digest mismatch"
    );
    println!("cargo:rustc-env=APPROVED_CODE_SHA={APPROVED}");
    fs::write(
        PathBuf::from(env::var_os("OUT_DIR").unwrap()).join("nn-code.nnbin"),
        bytes,
    )
    .unwrap();
    let sha = Command::new("git")
        .args(["rev-parse", "--short", "HEAD"])
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8(o.stdout).unwrap())
        .unwrap_or_else(|| "unknown".into());
    println!("cargo:rustc-env=BUILD_GIT_SHA={}", sha.trim());
    // Also rebuild on a commit in a linked worktree, where .git is a file.
    for name in ["HEAD", "refs/heads"] {
        if let Ok(out) = Command::new("git")
            .args(["rev-parse", "--git-path", name])
            .output()
        {
            if out.status.success() {
                println!(
                    "cargo:rerun-if-changed={}",
                    String::from_utf8_lossy(&out.stdout).trim()
                );
            }
        }
    }
}
