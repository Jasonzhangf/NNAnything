use serde_json::{json, Value};
use std::{fs, path::Path, process::Command};

#[test]
fn exact_config_lookup() {
    let repo = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let dir = std::env::temp_dir().join(format!("nn-struct-{}", std::process::id()));
    fs::create_dir(&dir).unwrap();
    let db = dir.join("state.db");
    let query = |root: &Path, file: &str, path: &str, rc: i32| {
        let out = Command::new(env!("CARGO_BIN_EXE_nn-code"))
            .args(["struct", "--repo"])
            .arg(root)
            .args([
                "--file",
                file,
                "--path",
                path,
                "--caller",
                "struct-test",
                "--db-path",
            ])
            .arg(&db)
            .output()
            .unwrap();
        let body: Value = serde_json::from_slice(&out.stdout).unwrap();
        assert_eq!(out.status.code(), Some(rc), "{file}:{path} {body}");
        assert_eq!(body["telemetry"]["status"], "persisted", "{body}");
        body
    };
    for (file, key) in [
        ("package.json", "scripts"),
        ("workflows/bounded-goal-planning.graph.json", "nodes"),
    ] {
        let doc: Value = serde_json::from_slice(&fs::read(repo.join(file)).unwrap()).unwrap();
        assert_eq!(query(&repo, file, key, 0)["value"], doc[key]);
    }
    let cargo = "scripts/native/Cargo.toml";
    let doc: toml::Value = toml::from_str(&fs::read_to_string(repo.join(cargo)).unwrap()).unwrap();
    assert_eq!(
        query(&repo, cargo, "package.publish", 0)["value"],
        json!(doc["package"]["publish"])
    );
    let yaml = "a/b:\n  '~test': [true, 42, null]\n";
    fs::write(dir.join("data.yml"), yaml).unwrap();
    let doc: serde_yaml::Value = serde_yaml::from_str(yaml).unwrap();
    assert_eq!(
        query(&dir, "data.yml", "/a~1b/~0test/1", 0)["value"],
        json!(doc["a/b"]["~test"][1])
    );
    let limit = 2 * 1024 * 1024;
    fs::write(
        dir.join("a.json"),
        format!("[true]{}", " ".repeat(limit - 6)),
    )
    .unwrap();
    assert_eq!(query(&dir, "a.json", "0", 0)["value"], true);
    assert_eq!(query(&dir, "a.json", "1", 1)["errorCode"], "PATH_NOT_FOUND");
    for path in ["[]", "..", "a | b", "select(.a)", "map(x)", "/bad~2", "a.*"] {
        assert_eq!(
            query(&dir, "a.json", path, 4)["errorCode"],
            "UNSUPPORTED_QUERY"
        );
    }
    fs::write(dir.join("a.json"), " ".repeat(limit + 1)).unwrap();
    assert_eq!(query(&dir, "a.json", "0", 4)["errorCode"], "FILE_TOO_LARGE");
    for bad in [b"{".as_slice(), &[0xff]] {
        fs::write(dir.join("a.json"), bad).unwrap();
        assert_eq!(query(&dir, "a.json", "0", 4)["errorCode"], "PARSE_ERROR");
    }
    assert_eq!(
        query(&dir, "../a.json", "0", 4)["errorCode"],
        "INVALID_PATH"
    );
    let result = Command::new("sqlite3")
        .arg(db)
        .arg("SELECT count(*), sum(flywheel_queued),
                     sum(status='not_found' AND terminal_reason='PATH_NOT_FOUND'
                         AND error_code IS NULL AND exit_code=1)
              FROM episodes JOIN receipts USING(run_id)
              WHERE caller_app='struct-test' AND model_id='struct' AND binary_version IS NOT NULL
                AND query_kind='struct' AND op='STRUCT'")
        .output()
        .unwrap();
    assert!(result.status.success(), "{}", String::from_utf8_lossy(&result.stderr));
    assert_eq!(result.stdout, b"17|0|1\n");
    fs::remove_dir_all(dir).unwrap();
}
