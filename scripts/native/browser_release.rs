use super::*;
use serde_json::{json, Value};
use std::os::unix::fs::OpenOptionsExt;
const BASELINE: &[u8] = include!(concat!(env!("OUT_DIR"), "/browser_model.rs"));
const DRIVER: &str = include_str!("../../application/browser-runner/driver.mjs");
pub const VERSION: &str = concat!(env!("CARGO_PKG_VERSION"), "+", env!("BUILD_GIT_SHA"));

pub fn driver(explicit: Option<&Path>) -> Result<PathBuf, String> {
    if let Some(p) = explicit {
        return p
            .is_file()
            .then(|| p.to_owned())
            .ok_or_else(|| format!("missing driver {}", p.display()));
    }
    cached_driver().map_err(|e| format!("driver cache: {e}"))
}
fn cached_driver() -> std::io::Result<PathBuf> {
    let cache = default_nn_home().join("cache");
    let hash = sha256::sha256_hex(DRIVER.as_bytes());
    let path = cache.join(format!("driver-{}.mjs", &hash[..12]));
    if fs::read(&path).is_ok_and(|b| sha256::sha256_hex(&b) == hash) {
        return Ok(path);
    }
    fs::create_dir_all(cache)?;
    let tmp = path.with_extension(format!("{}.tmp", std::process::id()));
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&tmp)?;
    file.write_all(DRIVER.as_bytes())
        .and_then(|_| fs::rename(&tmp, &path))
        .inspect_err(|_| {
            let _ = fs::remove_file(&tmp);
        })?;
    Ok(path)
}

pub struct Release {
    pub source: &'static str,
    pub driver_source: &'static str,
    pub digest: Option<String>,
    pub model: Result<nnbin::Model, String>,
}
impl Release {
    pub fn resolve(paths: &ResolvedPaths) -> Self {
        // @table:decisions First applicable row binds the bytes even when reading or decoding fails.
        let (source,file)=[(paths.explicit_model,"explicit_file",Some(&paths.model_path)),
 (!matches!(fs::symlink_metadata(&paths.model_path),Err(e) if e.kind()==std::io::ErrorKind::NotFound),"local_flywheel",Some(&paths.model_path)),
 (true,"embedded",None)].into_iter().find_map(|(active,s,p)|active.then_some((s,p))).unwrap();
        let bytes = file.map_or_else(
            || Ok(BASELINE.to_vec()),
            |p| fs::read(p).map_err(|e| format!("{}: {e}", p.display())),
        );
        let digest = bytes.as_ref().ok().map(|b| sha256::sha256_hex(b));
        let model = bytes.and_then(|b| {
            let mut m = nnbin::parse_nnbin_bytes(&b)?;
            if m.model_id != browser_flywheel::BROWSER_MODEL_ID
                || m.encoder_version != NN_BROWSER_POLICY_ENCODER_VERSION
            {
                return Err("MODEL_IDENTITY_MISMATCH".into());
            }
            m.digest = digest.clone().unwrap();
            Ok(m)
        });
        Self {
            source,
            driver_source: paths
                .driver_path
                .as_ref()
                .map_or("embedded_cached", |_| "explicit_file"),
            digest,
            model,
        }
    }
    pub fn stamp(&self, v: &mut Value) {
        v["binaryVersion"] = json!(VERSION);
        v["modelSource"] = json!(self.source);
        v["modelDigest"] = json!(self.digest);
        v["driverSource"] = json!(self.driver_source);
    }
}
