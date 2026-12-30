use serde_json::Value;
use std::{fs, path::PathBuf, process::Command};

struct Fixture(PathBuf);
impl Drop for Fixture {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).unwrap();
    }
}

#[test]
fn bug0034_language_cli() {
    let repo = Fixture(
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join(format!("target/lang-{}", std::process::id())),
    );
    fs::create_dir(&repo.0).unwrap();
    let cases: &[(&str, &str, &str, &[(&str, &str)])] = &[
        ("ets", "arkts", "export class Tunnel { connect(): void { run(); } }\nexport function changeVpn() {}\nexport function f<T>(x: T): T { return x; }", &[("class", "Tunnel"), ("method", "connect"), ("function", "changeVpn"), ("function", "f")]),
        ("dart", "flutter", "class Panel { void draw() { run(); } }\nenum Mode { dark }\nmixin Paint {}\nextension Style on Panel { int size() => 1; }\nFuture<void> start() async {}\n// class Fake {}\n/* outer /* inner */ class Ghost {} */ class Real {}\nT id<T>(T x) => x;\nT nested<T extends List<int>>(T x) => x;", &[("class", "Panel"), ("method", "draw"), ("enum", "Mode"), ("mixin", "Paint"), ("extension", "Style"), ("method", "size"), ("function", "start"), ("class", "Real"), ("function", "id"), ("function", "nested")]),
        ("ts", "ts", "export class Typed {}\nfunction f<T>(x: T): T { return x; }", &[("class", "Typed"), ("function", "f")]),
        ("js", "js", "function plain() {}", &[("function", "plain")]),
        ("rs", "rust", "pub fn native() {}", &[("fn", "native")]),
        ("py", "python", "def script(): pass", &[("def", "script")]),
        ("cpp", "cpp", "class Header {};", &[]),
        ("swift", "swift", "func mobile() {}", &[("func", "mobile")]),
    ];
    for (ext, _, src, _) in cases {
        fs::write(
            repo.0.join(format!("sample.{ext}")),
            format!("{src}\n// RouteMarker\n"),
        )
        .unwrap();
    }
    let run = |op: &str, scope: &str, args: &[&str]| {
        let out = Command::new(env!("CARGO_BIN_EXE_nn-code"))
            .args([op, "--repo"])
            .arg(&repo.0)
            .args(["--scope", scope])
            .args(args)
            .arg("--db-path")
            .arg(repo.0.join("state.sqlite"))
            .output()
            .unwrap();
        let body: Value = serde_json::from_slice(&out.stdout).unwrap();
        assert!(out.status.success(), "{op} {scope} {args:?}: {body}");
        body
    };
    for &(ext, alias, _, expected) in cases {
        let file = format!("sample.{ext}");
        let list = run("symbols", &file, &["--list"]);
        let rows = list["symbols"].as_array().unwrap();
        let actual: Vec<_> = rows
            .iter()
            .map(|r| (r["kind"].as_str().unwrap(), r["name"].as_str().unwrap()))
            .collect();
        println!(
            "symbols --scope {file} --list: {actual:?} skipped={}",
            list["skippedFiles"]
        );
        assert_eq!(actual, expected, "{list}");
        if matches!(ext, "ets" | "dart") {
            assert_eq!(
                run("symbols", ".", &["--list", "--language", ext])["symbols"],
                list["symbols"]
            );
        }
        let search = run(
            "search",
            ".",
            &["--language", alias, "--pattern", "RouteMarker"],
        );
        println!("search --language {alias}: {}", search["matches"]);
        assert_eq!(search["matchCount"], 1, "{search}");
        assert_eq!(search["matches"][0]["file"], file);
    }
}
