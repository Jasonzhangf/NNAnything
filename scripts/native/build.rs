use std::env;
use std::path::{Path, PathBuf};
use std::process::Command;

fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-changed=cua/platform/macos_objc_shim.m");

    let target_os = env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    if target_os != "macos" {
        return;
    }

    let manifest_dir = match env::var("CARGO_MANIFEST_DIR") {
        Ok(val) => PathBuf::from(val),
        Err(err) => {
            eprintln!("nn-native build error: CARGO_MANIFEST_DIR missing: {err}");
            std::process::exit(1);
        }
    };

    build_macos_shim(&manifest_dir);
}

fn build_macos_shim(manifest_dir: &Path) {
    let out_dir = match env::var("OUT_DIR") {
        Ok(val) => PathBuf::from(val),
        Err(err) => {
            eprintln!("nn-native build error: OUT_DIR missing: {err}");
            std::process::exit(1);
        }
    };
    let shim_src = manifest_dir.join("cua/platform/macos_objc_shim.m");
    let obj_path = out_dir.join("macos_objc_shim.o");
    let lib_path = out_dir.join("libnn_cua_objc.a");

    let clang_status = Command::new("/usr/bin/clang")
        .args([
            "-ObjC",
            "-fobjc-arc",
            "-O2",
            "-Wall",
            "-Wextra",
            "-Werror",
            "-mmacosx-version-min=14.0",
            "-c",
        ])
        .arg(&shim_src)
        .arg("-o")
        .arg(&obj_path)
        .status();

    match clang_status {
        Ok(status) if status.success() => {}
        Ok(status) => {
            eprintln!("nn-native clang failed with status {status}");
            std::process::exit(1);
        }
        Err(err) => {
            eprintln!("nn-native failed to invoke /usr/bin/clang: {err}");
            std::process::exit(1);
        }
    }

    let ar_status = Command::new("/usr/bin/ar")
        .arg("rcs")
        .arg(&lib_path)
        .arg(&obj_path)
        .status();

    match ar_status {
        Ok(status) if status.success() => {}
        Ok(status) => {
            eprintln!("nn-native ar failed with status {status}");
            std::process::exit(1);
        }
        Err(err) => {
            eprintln!("nn-native failed to invoke /usr/bin/ar: {err}");
            std::process::exit(1);
        }
    }

    println!("cargo:rustc-link-search=native={}", out_dir.display());
    println!("cargo:rustc-link-lib=static=nn_cua_objc");
    if let Ok(rt_out) = Command::new("/usr/bin/clang")
        .arg("--print-file-name=libclang_rt.osx.a")
        .output()
    {
        let rt_str = String::from_utf8_lossy(&rt_out.stdout).trim().to_string();
        if rt_out.status.success() && !rt_str.is_empty() {
            let rt_path = Path::new(&rt_str);
            if let Some(parent) = rt_path.parent() {
                if parent.exists() {
                    println!("cargo:rustc-link-search=native={}", parent.display());
                    println!("cargo:rustc-link-lib=static=clang_rt.osx");
                }
            }
        }
    }
    for fw in [
        "Foundation",
        "AppKit",
        "ApplicationServices",
        "CoreGraphics",
        "CoreFoundation",
        "ImageIO",
        "ScreenCaptureKit",
        "UniformTypeIdentifiers",
        "Vision",
    ] {
        println!("cargo:rustc-link-lib=framework={fw}");
    }
}
