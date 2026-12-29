use super::*;
use std::io::Read;

const LIMIT: u64 = 2 * 1024 * 1024;
const INVALID: &str = "ARGUMENTS_INVALID";
const BAD_QUERY: &str = "UNSUPPORTED_QUERY";
type Lookup<T> = Result<T, &'static str>;
type Parse = fn(&str) -> Lookup<Value>;

// @table:protocols object=StructPathQuery module=nn-code protocol=struct
const FLAGS: &[(&str, &str)] = &[
    ("--repo", "repo"),
    ("--file", "file"),
    ("--path", "path"),
    ("--format", "format"),
    ("--caller", "caller"),
    ("--db-path", "db_path"),
];
const FORMATS: &[(&str, &[&str], Parse)] = &[
    ("json", &["json"], |s| {
        serde_json::from_str(s).map_err(|_| "PARSE_ERROR")
    }),
    ("toml", &["toml"], |s| {
        toml::from_str::<toml::Value>(s)
            .map_err(|_| "PARSE_ERROR")
            .and_then(|v| serde_json::to_value(v).map_err(|_| "PARSE_ERROR"))
    }),
    ("yaml", &["yaml", "yml"], |s| {
        serde_yaml::from_str(s).map_err(|_| "PARSE_ERROR")
    }),
];
// @table:decisions object=StructOutcome module=nn-code
const OUTCOMES: &[(Option<&str>, &str, u8)] = &[
    (None, "achieved", 0),
    (Some("PATH_NOT_FOUND"), "not_found", 1),
];

struct StructPathQuery<'a> {
    file: &'a str,
    path: &'a str,
    format: &'a str,
}

fn pointer(path: &str) -> Lookup<String> {
    if path.contains("..")
        || path.contains(['[', ']', '|', '(', ')', '*', '?', '$', ';', '`', '{', '}'])
    {
        return Err(BAD_QUERY);
    }
    if path.starts_with('/') || path.is_empty() {
        return (!path.replace("~0", "").replace("~1", "").contains('~'))
            .then(|| path.to_owned())
            .ok_or(BAD_QUERY);
    }
    let keys = path.strip_prefix('.').unwrap_or(path);
    keys.split('.')
        .map(|key| {
            (!key.is_empty()
                && key
                    .chars()
                    .all(|c| c.is_alphanumeric() || "_@-".contains(c)))
            .then(|| format!("/{key}"))
            .ok_or(BAD_QUERY)
        })
        .collect()
}

impl StructPathQuery<'_> {
    fn lookup(&self, repo: &Path) -> Lookup<(&'static str, Value)> {
        let ptr = pointer(self.path)?;
        let file = Path::new(self.file);
        if file.is_absolute() || self.file.is_empty() {
            return Err("INVALID_PATH");
        }
        let ext = file
            .extension()
            .and_then(|s| s.to_str())
            .unwrap_or_default()
            .to_ascii_lowercase();
        let &(format, _, parse) = FORMATS
            .iter()
            .find(|(name, extensions, _)| {
                self.format == *name
                    || (self.format == "auto" && extensions.contains(&ext.as_str()))
            })
            .ok_or("UNSUPPORTED_FORMAT")?;
        let path = verify_confined_rel_path(repo, self.file).map_err(|_| "INVALID_PATH")?;
        if !path.is_file() {
            return Err("INVALID_PATH");
        }
        let mut bytes = Vec::new();
        fs::File::open(path)
            .map_err(|_| "READ_ERROR")?
            .take(LIMIT + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| "READ_ERROR")?;
        if bytes.len() as u64 > LIMIT {
            return Err("FILE_TOO_LARGE");
        }
        let mut doc = parse(std::str::from_utf8(&bytes).map_err(|_| "PARSE_ERROR")?)?;
        let value = doc.pointer_mut(&ptr).ok_or("PATH_NOT_FOUND")?.take();
        Ok((format, value))
    }
}

pub fn run(args: &[String]) -> ExitCode {
    match open_command_session(args) {
        Ok(mut session) => run_in(&mut session, args),
        Err(e) => reject_json("DB_OPEN_FAILED", &e),
    }
}
pub(crate) fn run_in(session: &mut CodeSession, args: &[String]) -> ExitCode {
    let started = now_ms();
    let mut flags = BTreeMap::new();
    for pair in args.chunks(2) {
        let [wire, value] = pair else {
            return reject(INVALID);
        };
        let Some(&(_, key)) = FLAGS.iter().find(|(flag, _)| *flag == wire) else {
            return reject(INVALID);
        };
        if flags.insert(key, value.as_str()).is_some() {
            return reject(INVALID);
        }
    }
    let (Some(&root), Some(&file), Some(&path)) = (
        flags.get("repo"),
        flags.get("file"),
        flags.get("path"),
    ) else {
        return reject(INVALID);
    };
    let Ok(repo) = fs::canonicalize(root) else {
        return reject("INVALID_REPO");
    };
    let CodeSession { context, db, .. } = session;
    context.source = "deterministic_scan";
    let query = StructPathQuery {
        file,
        path,
        format: flags.get("format").copied().unwrap_or("auto"),
    };
    let result = query.lookup(&repo);
    let code = result.as_ref().err().copied();
    let (_, status, rc) = OUTCOMES
        .iter()
        .copied()
        .find(|row| row.0 == code)
        .unwrap_or((code, "rejected", 4));
    let mut out = object!({"schema":"nnanything.nn-code.struct.v1","file":file,"path":path,"status":status,"errorCode":code});
    if let Ok((format, value)) = result {
        out["format"] = format.into();
        out["value"] = value;
    }
    let args = object!({"file":file,"path":path,"format":query.format});
    let repo_id = short_id_hex(repo.to_string_lossy().as_bytes());
    let receipt = record_scan(
            &context,
            &db,
            ("STRUCT", "struct", "deterministic_scan", "struct"),
            &repo_id,
            &repo,
            &[file.to_owned()],
            Lang::ConfigOrOther,
            path,
            started,
            status,
            code,
            false,
            rc.into(),
            &args,
            &out.to_string(),
        );
    match receipt {
        Ok(id) => out["runId"] = id.into(),
        Err(e) => context.failure = Some(e),
    }
    context.emit(&out.to_string());
    ExitCode::from(rc)
}

fn reject(code: &str) -> ExitCode {
    telemetry::output_line(&object!({"schema":"nnanything.nn-code.struct.v1","status":"rejected","errorCode":code}).to_string());
    ExitCode::from(4)
}
