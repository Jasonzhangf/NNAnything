use crate::{json::JsonVal, json_escape, now_ms};
use std::collections::{BTreeSet, HashSet};
use std::env;
use std::fs::{self, DirBuilder, File, OpenOptions, TryLockError};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

const MAX_BYTES: u64 = 10_000_000_000;
const LOCK_TIMEOUT: Duration = Duration::from_secs(5);
const REQUEST_SCHEMA: &str = "nnanything.nn-code.request-log.v1";
const MAX_REQUEST_HEADER_BYTES: u64 = 1024 * 1024;
const MAX_LOG_FRAME_BYTES: u64 = 64 * 1024 * 1024;

#[derive(Clone, Copy)]
pub enum ExternalRequestKind {
    Table,
    DiscoverVerify,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum LogKind {
    Bundle,
    Usage,
    UsageV1,
    DebugIndex,
    SampleIndex,
}

pub struct ReplayLog<'a> {
    pub run_id: String,
    pub directory: PathBuf,
    home: PathBuf,
    sample_pool: PathBuf,
    argv: &'a [String],
    started: u128,
    enabled: bool,
}

impl<'a> ReplayLog<'a> {
    pub fn new(argv: &'a [String], started: u128) -> Self {
        let home = env::var_os("NN_CODE_HOME")
            .map(PathBuf::from)
            .or_else(|| crate::resolve_home_dir().map(|path| path.join(".nn-node")))
            .unwrap_or_else(|| PathBuf::from(".nn-node"));
        let mut directory = env::var_os("NN_CODE_LOG_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join("logs"));
        let mut enabled = true;
        let mut flags = argv.iter().skip(1);
        while let Some(flag) = flags.next() {
            if flag == "--no-log" {
                enabled = false;
            } else if crate::takes_operand(flag) {
                if let Some(value) = flags.next() {
                    if value == "--no-log" && flag != "--pattern" {
                        enabled = false;
                    }
                    if flag == "--log-dir" && !value.starts_with("--") {
                        directory = PathBuf::from(value);
                    }
                }
            }
        }
        let sample_pool = env::var_os("NN_CODE_SAMPLE_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|| log_parent(&directory).join("samples"))
            .join("candidates.jsonl");
        Self {
            run_id: format!("nn-code-{started}-{}", std::process::id()),
            directory,
            home,
            sample_pool,
            argv,
            started,
            enabled,
        }
    }

    pub fn backend_args(&self) -> Vec<&str> {
        let mut args = vec![self.argv[0].as_str()];
        let mut flags = self.argv.iter().skip(1);
        while let Some(flag) = flags.next() {
            let operand = if crate::takes_operand(flag) {
                flags.next()
            } else {
                None
            };
            if flag == "--log-dir" && operand.is_some_and(|value| !value.starts_with("--")) {
                continue;
            }
            args.push(flag.as_str());
            args.extend(operand.map(String::as_str));
        }
        args
    }

    pub fn sample_pool(&self) -> &Path {
        &self.sample_pool
    }

    pub fn enabled(&self) -> bool {
        self.enabled
    }

    pub fn duration_ms(&self) -> u128 {
        now_ms().saturating_sub(self.started)
    }

    pub fn publish(
        &self,
        stdout: &[u8],
        stderr: &[u8],
        exit: u8,
        response: Option<(&[u8], &JsonVal)>,
    ) -> u8 {
        if self.enabled {
            let mut candidates = String::new();
            let archived = if let Some((archived, response)) = response {
                collect_candidates(response, "", &self.run_id, &mut candidates);
                archived
            } else {
                stdout
            };
            self.save(archived, stderr, exit, candidates.as_bytes(), None);
        }
        write_output(stdout, stderr, exit)
    }

    pub fn publish_legacy(
        &self,
        facts: &str,
        candidates: &str,
        debug: Option<&str>,
        exit: u8,
        render: impl Fn(&str, &str) -> String,
    ) -> u8 {
        let mut output = render("null", "null") + "\n";
        if self.enabled {
            let result = (|| {
                private_dir(&self.directory)?;
                let bundle = fs::canonicalize(&self.directory)?.join(&self.run_id);
                let pool = if debug.is_some()
                    && !candidates.is_empty()
                    && appendable_index(&self.sample_pool, LogKind::SampleIndex)
                {
                    json_escape(&self.sample_pool.to_string_lossy())
                } else {
                    "null".to_owned()
                };
                let rendered = render(&json_escape(&bundle.to_string_lossy()), &pool) + "\n";
                self.store(
                    rendered.as_bytes(),
                    &[],
                    exit,
                    candidates.as_bytes(),
                    Some((facts, debug)),
                )?;
                Ok::<_, io::Error>(rendered)
            })();
            match result {
                Ok(rendered) => output = rendered,
                Err(error) => eprintln!("nn-code: LOG_WRITE_FAILED {}: {error}", self.run_id),
            }
        }
        write_output(output.as_bytes(), &[], exit)
    }

    fn save(
        &self,
        response: &[u8],
        stderr: &[u8],
        exit: u8,
        candidates: &[u8],
        legacy: Option<(&str, Option<&str>)>,
    ) -> Option<PathBuf> {
        if !self.enabled {
            return None;
        }
        let result = self.store(response, stderr, exit, candidates, legacy);
        match result {
            Ok(path) => Some(path),
            Err(error) => {
                eprintln!("nn-code: LOG_WRITE_FAILED {}: {error}", self.run_id);
                None
            }
        }
    }

    fn store(
        &self,
        response: &[u8],
        stderr: &[u8],
        exit: u8,
        candidates: &[u8],
        legacy: Option<(&str, Option<&str>)>,
    ) -> io::Result<PathBuf> {
        let argv = self
            .argv
            .iter()
            .map(|arg| json_escape(arg))
            .collect::<Vec<_>>()
            .join(",");
        let cwd = env::current_dir()?;
        let duration = self.duration_ms();
        let request = format!(
            "{{\"schema\":\"{REQUEST_SCHEMA}\",\"runId\":{},\"timestampMs\":{},\"cwd\":{},\"argv\":[{argv}],\"exitCode\":{exit},\"durationMs\":{duration}}}\n",
            json_escape(&self.run_id), self.started, json_escape(&cwd.to_string_lossy()),
        );
        let mut files = vec![
            ("request.json", request.as_bytes()),
            ("response.json", response),
            ("candidates.jsonl", candidates),
        ];
        if !stderr.is_empty() {
            files.push(("stderr.log", stderr));
        }
        let debug = legacy.and_then(|(_, debug)| debug);
        if let Some((facts, debug)) = legacy {
            files.push(("facts.json", facts.as_bytes()));
            if let Some(debug) = debug {
                files.push(("debug.json", debug.as_bytes()));
            }
        }
        self.store_files(&files, candidates, debug)
    }

    fn store_files(
        &self,
        files: &[(&str, &[u8])],
        candidates: &[u8],
        debug: Option<&str>,
    ) -> io::Result<PathBuf> {
        let max = match env::var("NN_CODE_LOG_MAX_BYTES") {
            Ok(value) => value
                .parse::<u64>()
                .ok()
                .filter(|v| (1..=MAX_BYTES).contains(v))
                .ok_or_else(|| {
                    io::Error::other("NN_CODE_LOG_MAX_BYTES must be within 1..=10000000000")
                })?,
            Err(env::VarError::NotPresent) => MAX_BYTES,
            Err(error) => return Err(io::Error::other(error)),
        };
        let byte_count = files
            .iter()
            .map(|(_, bytes)| bytes.len() as u64)
            .sum::<u64>();
        private_dir(&self.home)?;
        private_dir(&self.directory)?;
        let home = fs::canonicalize(&self.home)?;
        let directory = fs::canonicalize(&self.directory)?;
        let parent = log_parent(&directory);
        let debug_pool = parent.join("debug.jsonl");
        let _lock = lock(&home)?;
        let final_path = directory.join(&self.run_id);
        match fs::symlink_metadata(&final_path) {
            Ok(_) => return Err(io::Error::new(io::ErrorKind::AlreadyExists, "log run ID already exists")),
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(error),
        }
        let sample_pool = std::path::absolute(&self.sample_pool)?;
        let debug_index = debug.filter(|_| appendable_index(&debug_pool, LogKind::DebugIndex));
        let save_samples = debug.is_some()
            && !candidates.is_empty()
            && appendable_index(&sample_pool, LogKind::SampleIndex);
        let append_count = debug_index.map_or(0, |text| text.len() as u64)
            + if save_samples {
                candidates.len() as u64
            } else {
                0
            };
        if byte_count.saturating_add(append_count) > max {
            return Err(io::Error::other("one request exceeds the log byte limit"));
        }

        let location_index = home.join(".nn-code-log-locations.jsonl");
        let (directories, pools, registration) =
            locations(&location_index, &directory, &sample_pool)?;
        let mut total = 0u64;
        let mut seen = HashSet::new();
        let mut evict = Vec::new();
        // Read nested registrations first so overlapping directories count their files only once.
        let mut directories: Vec<_> = directories.into_iter().collect();
        directories.sort_unstable_by_key(|path| std::cmp::Reverse(path.components().count()));
        for registered in &directories {
            let entries = match fs::read_dir(registered) {
                Ok(entries) if fs::canonicalize(registered)? == *registered => entries,
                Ok(_) => continue,
                Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
                Err(error) => return Err(error),
            };
            for entry in entries {
                let entry = entry?;
                let path = entry.path();
                let meta = fs::symlink_metadata(&path)?;
                let name = entry.file_name();
                let name = name.to_string_lossy();
                if meta.is_dir()
                    && name
                        .strip_prefix(".pending-")
                        .is_some_and(|id| is_run_id(id) && owned_bundle(&path, id, true))
                {
                    fs::remove_dir_all(&path)?;
                    continue;
                }
                let bytes = disk_bytes(&path, &meta, &mut seen)?;
                total = total.saturating_add(bytes);
                let kind = if meta.is_dir() && is_run_id(&name) {
                    Some(LogKind::Bundle)
                } else if meta.is_file() {
                    match path.extension().and_then(|ext| ext.to_str()) {
                        Some("jsonl") => Some(LogKind::Usage),
                        Some("json") => Some(LogKind::UsageV1),
                        _ => None,
                    }
                } else {
                    None
                };
                if let Some(kind) = kind {
                    evict.push((meta.modified()?, path, kind, bytes));
                }
            }
        }
        for (path, kind) in pools
            .into_iter()
            .map(|path| (path, LogKind::SampleIndex))
            .chain(
                directories
                    .iter()
                    .map(|dir| (log_parent(dir).join("debug.jsonl"), LogKind::DebugIndex)),
            )
        {
            let meta = match fs::symlink_metadata(&path) {
                Ok(meta) if meta.is_file() => meta,
                Ok(_) => continue,
                Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
                Err(error) => return Err(error),
            };
            let canonical = fs::canonicalize(&path)?;
            if seen.insert(canonical.clone()) {
                total = total.saturating_add(meta.len());
            }
            if canonical == path
                && !evict
                    .iter()
                    .any(|(_, other, other_kind, _)| other == &path && *other_kind == kind)
            {
                evict.push((meta.modified()?, path, kind, meta.len()));
            }
        }
        let index_bytes = fs::metadata(&location_index)
            .map(|meta| meta.len())
            .unwrap_or(0);
        if !seen.contains(&location_index) {
            total = total.saturating_add(index_bytes);
        }

        evict.sort_unstable_by(|left, right| (left.0, &left.1).cmp(&(right.0, &right.1)));
        let mut required = total
            .saturating_add(byte_count)
            .saturating_add(append_count)
            .saturating_add(
                registration
                    .as_ref()
                    .map_or(0, |text| (text.len() as u64).saturating_sub(index_bytes)),
            );
        let mut remove = Vec::new();
        for (_, path, kind, bytes) in evict {
            if required <= max {
                break;
            }
            if owned_log(&path, kind) {
                required = required.saturating_sub(bytes);
                remove.push((path, kind));
            }
        }
        if required > max {
            return Err(io::Error::other(
                "non-rotatable log data exceeds the byte limit",
            ));
        }
        for (path, kind) in remove {
            if matches!(kind, LogKind::Bundle) {
                fs::remove_dir_all(path)?;
            } else {
                fs::remove_file(path)?;
            }
        }

        let pending = directory.join(format!(".pending-{}", self.run_id));
        if let Some(registration) = registration {
            let next = home.join(format!(".pending-locations-{}", self.run_id));
            let write_index = (|| {
                let mut options = OpenOptions::new();
                options.write(true).create_new(true);
                #[cfg(unix)]
                {
                    use std::os::unix::fs::OpenOptionsExt;
                    options.mode(0o600);
                }
                options.open(&next)?.write_all(registration.as_bytes())?;
                fs::rename(&next, &location_index)
            })();
            if let Err(error) = write_index {
                let _ = fs::remove_file(&next);
                return Err(error);
            }
        }
        private_dir_with_mode(&pending, false)?;
        let publish = (|| {
            for (name, bytes) in files {
                fs::write(pending.join(name), bytes)?;
            }
            fs::rename(&pending, &final_path)
        })();
        if let Err(error) = publish {
            let _ = fs::remove_dir_all(&pending);
            return Err(error);
        }
        let append_indexes = || {
            if save_samples {
                append(&sample_pool, candidates)?;
            }
            if let Some(debug) = debug_index {
                append(&debug_pool, debug.as_bytes())?;
            }
            Ok::<(), io::Error>(())
        };
        if let Err(error) = append_indexes() {
            eprintln!("nn-code: LOG_INDEX_WRITE_FAILED {}: {error}", self.run_id);
        }
        Ok(final_path)
    }
}

pub fn store_external_log(kind: ExternalRequestKind, args: &[String]) -> io::Result<()> {
    let command = match kind {
        ExternalRequestKind::Table => "table",
        ExternalRequestKind::DiscoverVerify => "discover-verify",
    };
    let invalid = |message| io::Error::new(io::ErrorKind::InvalidInput, format!("{command}: {message}"));
    if !args.is_empty() {
        return Err(invalid("request log writer takes no arguments"));
    }
    let frame = io::read_to_string(io::stdin().lock().take(MAX_LOG_FRAME_BYTES + 1))?;
    if frame.len() as u64 > MAX_LOG_FRAME_BYTES {
        return Err(invalid("request log frame exceeds 64 MiB"));
    }
    let mut fields = crate::json::parse_object_fields(&frame)
        .map_err(|_| invalid("invalid JSON request log frame"))?;
    let Some((request_raw, request)) = fields.remove("request") else {
        return Err(invalid("missing log request"));
    };
    let Some((response_raw, response)) = fields.remove("response") else {
        return Err(invalid("missing log response"));
    };
    if !fields.is_empty() {
        return Err(invalid("unexpected request log frame fields"));
    }
    let run_id = request
        .field_str("runId")
        .filter(|id| id.len() <= 96 && is_run_id(id))
        .ok_or_else(|| invalid("invalid request log run ID"))?;
    if response.field_str("runId") != Some(run_id) {
        return Err(invalid("log response run ID does not match request"));
    }
    let timestamp = run_id["nn-code-".len()..]
        .split_once('-')
        .and_then(|(time, _)| time.parse::<u64>().ok())
        .filter(|time| *time <= (1 << 53) - 1);
    let argv = request.field("argv").and_then(JsonVal::as_arr);
    let transport_valid = match kind {
        ExternalRequestKind::Table => matches!(request.field_str("transport"), Some("cli" | "api")),
        ExternalRequestKind::DiscoverVerify => request.field("transport").is_none(),
    };
    let command_valid = argv.is_some_and(|args| {
        args.first().and_then(JsonVal::as_str) == Some(command)
            && args.iter().all(|arg| arg.as_str().is_some())
    });
    let exit_valid = request.field_f64("exitCode").is_some_and(|code| {
        code.fract() == 0.0 && (0.0..=255.0).contains(&code)
    });
    let duration_valid = request
        .field_f64("durationMs")
        .is_some_and(|ms| ms.is_finite() && ms >= 0.0);
    if request.field_str("schema") != Some(REQUEST_SCHEMA)
        || !transport_valid
        || !request.field_str("cwd").is_some_and(|cwd| !cwd.is_empty())
        || !timestamp.is_some_and(|time| request.field_f64("timestampMs") == Some(time as f64))
        || !command_valid
        || !exit_valid
        || !duration_valid
        || request_raw.contains('\n')
        || request_raw.len() as u64 >= MAX_REQUEST_HEADER_BYTES
    {
        return Err(invalid("invalid request log record"));
    }
    // Use the caller's raw objects rather than reserializing JSON through f64 or Unicode decoding.
    let request_line = format!("{request_raw}\n");
    let response_line = format!("{response_raw}\n");
    let mut candidates = String::new();
    if matches!(kind, ExternalRequestKind::DiscoverVerify) {
        collect_candidates(&response, "", run_id, &mut candidates);
    }
    let logging_argv = [command.to_owned()];
    let mut log = ReplayLog::new(&logging_argv, 0);
    log.run_id = run_id.to_owned();
    log.store_files(
        &[
            ("request.json", request_line.as_bytes()),
            ("response.json", response_line.as_bytes()),
            ("candidates.jsonl", candidates.as_bytes()),
        ],
        candidates.as_bytes(),
        None,
    )?;
    Ok(())
}

fn log_parent(directory: &Path) -> &Path {
    directory
        .parent()
        .filter(|path| !path.as_os_str().is_empty())
        .unwrap_or(Path::new("."))
}

type Locations = (BTreeSet<PathBuf>, BTreeSet<PathBuf>, Option<String>);

fn locations(index: &Path, directory: &Path, pool: &Path) -> io::Result<Locations> {
    let history = match fs::symlink_metadata(index) {
        Ok(meta) if meta.is_file() => fs::read_to_string(index)?,
        Ok(_) => {
            return Err(io::Error::other(
                "log location index must be a regular file",
            ))
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => String::new(),
        Err(error) => return Err(error),
    };
    let mut directories = BTreeSet::from([log_parent(index).join("logs")]);
    let mut pools = BTreeSet::from([log_parent(index).join("samples/candidates.jsonl")]);
    let mut registered = false;
    for line in history.lines() {
        let row = crate::json::parse_json_record(line)
            .map_err(|_| io::Error::other("invalid log location index"))?;
        let log_dir = row
            .field_str("directory")
            .map(PathBuf::from)
            .filter(|path| path.is_absolute());
        let sample_pool = row
            .field_str("samplePool")
            .map(PathBuf::from)
            .filter(|path| path.is_absolute());
        let (Some(log_dir), Some(sample_pool)) = (log_dir, sample_pool) else {
            return Err(io::Error::other("invalid log location path"));
        };
        registered |= log_dir == directory && sample_pool == pool;
        directories.insert(log_dir);
        pools.insert(sample_pool);
    }
    directories.insert(directory.to_path_buf());
    pools.insert(pool.to_path_buf());
    let entry = (!registered).then(|| {
        format!(
            "{history}{{\"directory\":{},\"samplePool\":{}}}\n",
            json_escape(&directory.to_string_lossy()),
            json_escape(&pool.to_string_lossy())
        )
    });
    Ok((directories, pools, entry))
}

fn write_output(stdout: &[u8], stderr: &[u8], exit: u8) -> u8 {
    let _ = io::stderr().write_all(stderr);
    match io::stdout().write_all(stdout) {
        Ok(()) => exit,
        Err(_) => 2,
    }
}

fn private_dir(path: &Path) -> io::Result<()> {
    private_dir_with_mode(path, true)
}

fn private_dir_with_mode(path: &Path, recursive: bool) -> io::Result<()> {
    let mut builder = DirBuilder::new();
    builder.recursive(recursive);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(path)
}

fn private_file(path: &Path, append: bool) -> io::Result<File> {
    let mut options = OpenOptions::new();
    options
        .create(true)
        .write(true)
        .append(append)
        .truncate(false);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(path)
}

fn lock(parent: &Path) -> io::Result<File> {
    let lock = private_file(&parent.join(".nn-code-logs.lock"), false)?;
    let started = Instant::now();
    loop {
        match lock.try_lock() {
            Ok(()) => return Ok(lock),
            Err(TryLockError::WouldBlock) if started.elapsed() < LOCK_TIMEOUT => {
                std::thread::sleep(Duration::from_millis(10))
            }
            Err(TryLockError::WouldBlock) => {
                return Err(io::Error::other("log quota lock timed out"))
            }
            Err(TryLockError::Error(error)) => return Err(error),
        }
    }
}

fn is_run_id(name: &str) -> bool {
    name.strip_prefix("nn-code-")
        .and_then(|rest| rest.split_once('-'))
        .is_some_and(|(time, pid)| {
            !time.is_empty()
                && !pid.is_empty()
                && time.bytes().all(|ch| ch.is_ascii_digit())
                && pid.bytes().all(|ch| ch.is_ascii_digit())
        })
}

fn owned_log(path: &Path, kind: LogKind) -> bool {
    if matches!(kind, LogKind::Bundle) {
        return path
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|id| owned_bundle(path, id, false));
    }
    if !fs::symlink_metadata(path).is_ok_and(|meta| meta.is_file()) {
        return false;
    }
    if matches!(kind, LogKind::UsageV1) {
        let mut prefix = Vec::new();
        return File::open(path)
            .and_then(|file| file.take(4096).read_to_end(&mut prefix))
            .is_ok()
            && crate::json::object_prefix_string(&prefix, "schema").as_deref()
                == Some("nnanything.nn-code.run-log.v1");
    }
    match kind {
        LogKind::DebugIndex => return owned_index(path, "nnanything.nn-code.debug.v1"),
        LogKind::SampleIndex => return owned_index(path, "nnanything.nn-code.replay-candidate.v1"),
        _ => {}
    }
    let Some(entry) = read_log_header(path) else {
        return false;
    };
    match kind {
        LogKind::Bundle | LogKind::UsageV1 | LogKind::DebugIndex | LogKind::SampleIndex => {
            unreachable!()
        }
        LogKind::Usage => {
            let active_marker = path.file_stem().map(|name| {
                let mut marker = std::ffi::OsString::from(".active-");
                marker.push(name);
                path.with_file_name(marker)
            });
            entry.field_str("schema") == Some("nnanything.nn-code.usage-log.v2")
                && entry.field_str("kind") == Some("start")
                && active_marker.is_some_and(|marker| {
                    fs::symlink_metadata(marker)
                        .is_err_and(|error| error.kind() == io::ErrorKind::NotFound)
                })
        }
    }
}

fn owned_index(path: &Path, schema: &str) -> bool {
    let Ok(file) = File::open(path) else {
        return false;
    };
    let mut reader = BufReader::new(file);
    let mut line = String::new();
    let mut had_record = false;
    loop {
        line.clear();
        match reader.by_ref().take(1024 * 1024).read_line(&mut line) {
            Ok(0) => return had_record,
            Ok(_)
                if line.ends_with('\n')
                    && crate::json::parse_json_record(&line)
                        .is_ok_and(|row| row.field_str("schema") == Some(schema)) =>
            {
                had_record = true
            }
            _ => return false,
        }
    }
}

fn read_log_header(path: &Path) -> Option<JsonVal> {
    let read = || {
        let mut line = String::new();
        BufReader::new(File::open(path)?.take(MAX_REQUEST_HEADER_BYTES)).read_line(&mut line)?;
        Ok::<_, io::Error>(line)
    };
    read()
        .ok()
        .and_then(|line| crate::json::parse_json_record(&line).ok())
}

fn owned_bundle(path: &Path, id: &str, pending: bool) -> bool {
    let request = path.join("request.json");
    if !fs::symlink_metadata(&request).is_ok_and(|meta| meta.is_file()) {
        return false;
    }
    let owned_request = read_log_header(&request).is_some_and(|header| {
        header.field_str("runId") == Some(id)
            && (header.field_str("schema") == Some(REQUEST_SCHEMA)
                || (!pending
                    && header.field("argv").and_then(JsonVal::as_arr).is_some()
                    && header.field_f64("timestampMs").is_some()))
    });
    owned_request
        && fs::read_dir(path).is_ok_and(|mut entries| {
            entries.all(|entry| {
                entry.is_ok_and(|file| {
                    file.file_type().is_ok_and(|kind| kind.is_file())
                        && file.file_name().to_str().is_some_and(|name| {
                            matches!(
                                name,
                                "request.json"
                                    | "response.json"
                                    | "candidates.jsonl"
                                    | "stderr.log"
                                    | "facts.json"
                                    | "debug.json"
                            )
                        })
                })
            })
        })
}

fn appendable_index(path: &Path, kind: LogKind) -> bool {
    match fs::symlink_metadata(path) {
        Ok(_) => owned_log(path, kind),
        Err(error) => error.kind() == io::ErrorKind::NotFound,
    }
}

fn disk_bytes(path: &Path, meta: &fs::Metadata, seen: &mut HashSet<PathBuf>) -> io::Result<u64> {
    if meta.is_dir() {
        fs::read_dir(path)?.try_fold(0u64, |total, entry| {
            let child = entry?.path();
            Ok(total.saturating_add(disk_bytes(&child, &fs::symlink_metadata(&child)?, seen)?))
        })
    } else if meta.is_file() && seen.insert(path.to_path_buf()) {
        Ok(meta.len())
    } else {
        Ok(0)
    }
}

fn append(path: &Path, content: &[u8]) -> io::Result<()> {
    if let Some(parent) = path.parent() {
        private_dir(parent)?;
    }
    private_file(path, true)?.write_all(content)
}

fn collect_candidates(value: &JsonVal, pointer: &str, run_id: &str, out: &mut String) {
    match value {
        JsonVal::Obj(fields) => {
            let mut fields: Vec<_> = fields.iter().collect();
            fields.sort_unstable_by(|left, right| left.0.cmp(right.0));
            for (key, child) in fields {
                let key = key.replace('~', "~0").replace('/', "~1");
                collect_candidates(child, &format!("{pointer}/{key}"), run_id, out);
            }
        }
        JsonVal::Arr(items)
            if !items.is_empty()
                && items.iter().all(|item| {
                    item.field("vector")
                        .and_then(JsonVal::as_arr)
                        .is_some_and(|vector| {
                            vector.len() == 64
                                && vector
                                    .iter()
                                    .all(|n| n.as_f64().is_some_and(f64::is_finite))
                        })
                }) =>
        {
            // The response already holds exact inputs, scores and evidence. Index it without copying or relabeling.
            out.push_str(&format!(
                "{{\"schema\":\"nnanything.nn-code.replay-group.v1\",\"runId\":{},\"responsePointer\":{},\"candidateCount\":{},\"trainingEligible\":false,\"goldLabel\":null}}\n",
                json_escape(run_id), json_escape(pointer), items.len(),
            ));
        }
        JsonVal::Arr(items) => {
            for (index, child) in items.iter().enumerate() {
                collect_candidates(child, &format!("{pointer}/{index}"), run_id, out);
            }
        }
        _ => {}
    }
}
