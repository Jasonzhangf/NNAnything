#!/usr/bin/env python3
"""Archive nn-code receipts and index distinct, replayable sample inputs."""
import argparse
from contextlib import closing
import json
import math
import os
import re
import sqlite3
import stat
from pathlib import Path
from tempfile import NamedTemporaryFile
from zipfile import ZIP_DEFLATED, BadZipFile, ZipFile

RUN_NAME = re.compile(r"nn-code-\d+-[a-f0-9]+")
FILES = ("request.json", "response.json", "facts.json", "debug.json", "stderr.log", "candidates.jsonl")
GROUP = "nnanything.nn-code.replay-group.v1"
INLINE = "nnanything.nn-code.replay-candidate.v1"
REQUEST_LOG = "nnanything.nn-code.request-log.v1"
SCHEMA = """
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS runs (run_id TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS samples (
    sample_id INTEGER PRIMARY KEY, input_key TEXT NOT NULL UNIQUE
);
CREATE TABLE IF NOT EXISTS occurrences (
    run_id TEXT NOT NULL REFERENCES runs, line INTEGER NOT NULL,
    sample_id INTEGER NOT NULL REFERENCES samples, response_pointer TEXT,
    PRIMARY KEY (run_id, line)
);
CREATE TABLE IF NOT EXISTS screened (
    run_id TEXT NOT NULL REFERENCES runs, line INTEGER NOT NULL, reason TEXT NOT NULL,
    PRIMARY KEY (run_id, line)
);
CREATE TABLE IF NOT EXISTS pending_context (
    source_pool TEXT NOT NULL, run_id TEXT, raw_record TEXT NOT NULL,
    PRIMARY KEY (source_pool, raw_record)
);
"""


def response_at(response, pointer):
    if not isinstance(pointer, str) or not pointer.startswith("/"):
        raise ValueError("invalid_response_pointer")
    for part in pointer.split("/")[1:]:
        key = part.replace("~1", "/").replace("~0", "~")
        response = response[int(key)] if isinstance(response, list) and key.isdecimal() else response[key]
    return response


def vector(values):
    if not isinstance(values, list) or not values or any(
        type(value) not in (int, float) or not math.isfinite(value) for value in values
    ):
        raise ValueError("invalid_model_input")
    return values


def sample_input(row, response):
    schema = row["schema"]
    if schema == INLINE:
        identity = {key: row.get(key) for key in (
            "modelRoute", "language", "sourceFile", "sourceLine", "sourceCol",
            "targetSymbol", "targetDeclFiles", "candidateRef",
        )}
        return None, identity, vector(row["x"])
    if schema != GROUP:
        raise ValueError("unsupported_sample_schema")
    pointer = row["responsePointer"]
    candidates = response_at(response, pointer)
    if not isinstance(candidates, list) or not candidates or len(candidates) != row["candidateCount"]:
        raise ValueError("candidate_group_size_mismatch")
    return pointer, None, [
        [candidate.get("action", candidate.get("candidateRef")), candidate.get("route"),
         vector(candidate["vector"]), candidate.get("missingMode")]
        for candidate in candidates
    ]


def is_table_request(request):
    argv = request.get("argv") if isinstance(request, dict) else None
    return isinstance(argv, list) and argv[:1] == ["table"]


def read_request(run_id, files):
    if "request.json" not in files or "candidates.jsonl" not in files:
        raise ValueError("incomplete_request_receipt")
    request = json.loads(files["request.json"])
    if not isinstance(request, dict) or request.get("runId") != run_id:
        raise ValueError("request_run_id_mismatch")
    if is_table_request(request) or files["candidates.jsonl"] == b"":
        validate_receipt_without_candidates(run_id, files, request)
    return request


def validate_receipt_without_candidates(run_id, files, request):
    argv = request.get("argv")
    if (request.get("schema") != REQUEST_LOG or not isinstance(argv, list)
            or any(not isinstance(arg, str) for arg in argv)
            or type(request.get("exitCode")) is not int):
        raise ValueError("invalid_request_receipt")
    if files["candidates.jsonl"] != b"" or "response.json" not in files:
        raise ValueError("incomplete_request_receipt")
    response = json.loads(files["response.json"])
    if is_table_request(request):
        if request.get("transport") not in ("cli", "api"):
            raise ValueError("invalid_table_request")
        if not isinstance(response, dict) or response.get("runId") != run_id:
            raise ValueError("table_response_run_id_mismatch")
        return
    if not isinstance(response, dict) or not isinstance(response.get("status"), str) or not response["status"]:
        raise ValueError("invalid_response_receipt")
    if "runId" in response and response["runId"] != run_id:
        raise ValueError("response_run_id_mismatch")


def model_binding(response, run_id):
    model = response.get("model")
    # Keep unidentified models distinct across runs.
    if not isinstance(model, dict) or not model.get("modelId") or not model.get("version"):
        return [run_id]
    return [model.get(key) for key in ("modelId", "version", "encoderVersion", "route", "packageRef")]


def nested_sample_inputs(inputs, response):
    trace = response.get("trace")
    request_ref = trace.get("requestRef") if isinstance(trace, dict) else None
    if not isinstance(request_ref, str) or not request_ref:
        return inputs
    # Keep the source receipt and remove only its enclosing request identity from the key.
    prefix = "[" + json.dumps(request_ref, ensure_ascii=False) + ","
    stable = []
    for action, *remaining in inputs:
        receipt_ref = action.get("receiptRef") if isinstance(action, dict) else None
        if isinstance(receipt_ref, str) and receipt_ref.startswith(prefix):
            action = {**action, "receiptRef": "[" + receipt_ref[len(prefix):]}
        stable.append([action, *remaining])
    return stable


def entries(run_id, files):
    request = read_request(run_id, files)
    if files["candidates.jsonl"] == b"":
        return
    response = json.loads(files["response.json"]) if "response.json" in files else {}
    outer_binding = model_binding(response, run_id)
    for line, raw in enumerate(files["candidates.jsonl"].splitlines(), start=1):
        try:
            row = json.loads(raw)
            if row["runId"] != run_id:
                raise ValueError("candidate_run_id_mismatch")
            pointer, identity, inputs = sample_input(row, response)
            binding = outer_binding
            if pointer is not None and pointer.startswith("/verificationReceipts/"):
                invocation = response_at(response, "/".join(pointer.split("/")[:5]))
                binding = [model_binding(invocation["response"], run_id), invocation["argv"]]
                inputs = nested_sample_inputs(inputs, invocation["response"])
            key = json.dumps([request.get("cwd"), request["argv"], binding, row["schema"],
                              pointer, identity, inputs], sort_keys=True, separators=(",", ":"), allow_nan=False)
        except (ValueError, KeyError, TypeError, IndexError, AttributeError, OverflowError) as error:
            yield line, None, None, str(error) if type(error) is ValueError else type(error).__name__
        else:
            yield line, pointer, key, None


def read_archive(path):
    with ZipFile(path) as pack:
        return {name: pack.read(name) for name in FILES if name in pack.namelist()}


def retains_recovered_candidates(run_id, archived, files):
    if files["candidates.jsonl"] != b"" or not archived.get("candidates.jsonl"):
        return False
    if any(archived.get(name) != files.get(name) for name in FILES if name != "candidates.jsonl"):
        return False
    response = json.loads(files["response.json"])
    pointers = set()
    try:
        for raw in archived["candidates.jsonl"].splitlines():
            row = json.loads(raw)
            if (row["schema"] != GROUP or row["runId"] != run_id
                    or row["trainingEligible"] is not False or row["goldLabel"] is not None):
                return False
            pointer, _, _ = sample_input(row, response)
            if pointer in pointers:
                return False
            pointers.add(pointer)
    except (ValueError, KeyError, TypeError, IndexError, AttributeError, OverflowError):
        return False
    return bool(pointers)


def put_archive(target, files):
    if not target.exists():
        with NamedTemporaryFile(prefix=".nn-code-", dir=target.parent) as tmp:
            with ZipFile(tmp, "w", ZIP_DEFLATED) as pack:
                for name, content in files.items():
                    pack.writestr(name, content)
            tmp.flush()
            os.fsync(tmp.fileno())
            try:
                os.link(tmp.name, target)
                return True
            except FileExistsError:
                pass
    archived = read_archive(target)
    if archived != files and not retains_recovered_candidates(target.stem, archived, files):
        raise ValueError("run_id_collides_with_different_archive")
    return False


def collect(log_dir, runs, errors):
    archived = 0
    for source in sorted(log_dir.iterdir()):
        if not RUN_NAME.fullmatch(source.name):
            continue
        try:
            if not stat.S_ISDIR(source.lstat().st_mode):
                continue
            files = {
                name: path.read_bytes()
                for name in FILES
                if (path := source / name).exists() and stat.S_ISREG(path.lstat().st_mode)
            }
            read_request(source.name, files)
            archived += int(put_archive(runs / (source.name + ".zip"), files))
        except (OSError, ValueError, BadZipFile) as error:
            errors[str(source)] = str(error)
    return archived


def add_run(db, run_id, rows):
    with db:
        if db.execute("INSERT OR IGNORE INTO runs VALUES (?)", (run_id,)).rowcount == 0:
            return False
        for line, pointer, key, reason in rows:
            if reason is not None:
                db.execute("INSERT INTO screened VALUES (?, ?, ?)", (run_id, line, reason))
                continue
            db.execute("INSERT OR IGNORE INTO samples (input_key) VALUES (?)", (key,))
            sample_id, = db.execute("SELECT sample_id FROM samples WHERE input_key = ?", (key,)).fetchone()
            db.execute("INSERT INTO occurrences VALUES (?, ?, ?, ?)", (run_id, line, sample_id, pointer))
    return True


def inventory(db):
    return {
        "runs": db.execute("SELECT COUNT(*) FROM runs").fetchone()[0],
        "samples": db.execute("SELECT COUNT(*) FROM samples").fetchone()[0],
        "occurrences": db.execute("SELECT COUNT(*) FROM occurrences").fetchone()[0],
        "screened": db.execute("SELECT COUNT(*) FROM screened").fetchone()[0],
        "pendingContext": db.execute("""
            SELECT COUNT(*) FROM pending_context p
            WHERE NOT EXISTS (SELECT 1 FROM runs WHERE run_id = p.run_id)
        """).fetchone()[0],
    }


def retain_pool_records(db, pools, errors):
    for pool in pools:
        try:
            with pool.open() as stream, db:
                for line in stream:
                    raw = line.rstrip("\n")
                    if not raw.strip():
                        continue
                    try:
                        run_id = json.loads(raw)["runId"]
                    except (ValueError, KeyError, TypeError):
                        run_id = None
                    if not isinstance(run_id, str):
                        run_id = None
                    db.execute("""
                        INSERT OR IGNORE INTO pending_context
                        SELECT ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM runs WHERE run_id = ?)
                    """, (str(pool), run_id, raw, run_id))
        except (OSError, UnicodeError) as error:
            errors[str(pool)] = str(error)


def run_archive(archive, log_dirs, pools, verify):
    runs = archive / "runs"
    index = archive / "samples.sqlite3"
    if any(directory.resolve() in {runs.resolve(), archive.resolve()} for directory in log_dirs):
        raise ValueError("log input and archive output must be distinct directories")
    if verify:
        if not runs.is_dir() or not index.is_file():
            raise ValueError("sample archive and index must exist before verification")
    else:
        runs.mkdir(parents=True, exist_ok=True)
    report = {"archivedRuns": 0, "indexedRuns": 0, "verifiedRuns": 0, "errors": {}}
    for log_dir in log_dirs:
        try:
            report["archivedRuns"] += collect(log_dir, runs, report["errors"])
        except OSError as error:
            report["errors"][str(log_dir)] = str(error)
    with closing(sqlite3.connect(index)) as db:
        if not verify:
            db.executescript(SCHEMA)
        indexed = {item[0] for item in db.execute("SELECT run_id FROM runs")}
        for path in sorted(runs.glob("nn-code-*.zip")):
            if not verify and path.stem in indexed:
                continue
            try:
                rows = list(entries(path.stem, read_archive(path)))
                if verify:
                    expected = [(line, pointer, key, reason) for line, pointer, key, reason in db.execute("""
                        SELECT o.line, o.response_pointer, s.input_key, NULL FROM occurrences o
                        JOIN samples s ON s.sample_id = o.sample_id WHERE o.run_id = ?
                        UNION ALL SELECT line, NULL, NULL, reason FROM screened WHERE run_id = ?
                        ORDER BY 1
                    """, (path.stem, path.stem))]
                    if path.stem not in indexed or rows != expected:
                        raise ValueError("archive_index_mismatch")
                    report["verifiedRuns"] += 1
                else:
                    report["indexedRuns"] += int(add_run(db, path.stem, rows))
            except (OSError, ValueError, KeyError, TypeError, AttributeError, BadZipFile) as error:
                report["errors"][path.stem] = str(error)
        retain_pool_records(db, pools, report["errors"])
        report["inventory"] = inventory(db)
        if verify and report["verifiedRuns"] != report["inventory"]["runs"]:
            report["errors"]["inventory"] = "archived runs and index disagree"
    return report


def default_log_inputs():
    home = Path(os.environ.get("NN_CODE_HOME", Path.home() / ".nn-node"))
    default = home / "logs"
    registry = home / ".nn-code-log-locations.jsonl"
    directories = {default}
    pools = {home / "samples/candidates.jsonl"}
    if registry.is_file():
        for line in registry.read_text().splitlines():
            location = json.loads(line)
            directories.add(Path(location["directory"]))
            if "samplePool" in location:
                pools.add(Path(location["samplePool"]))
    available = {path.resolve() for path in directories if path.is_dir()}
    override = os.environ.get("NN_CODE_LOG_DIR")
    if override:
        available.add(Path(override).resolve())
    return sorted(available) or [default], sorted(path.resolve() for path in pools if path.is_file())


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--archive-dir", type=Path,
                        default=Path(__file__).resolve().parents[1] / "training/samples/nn-code-usage")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--log-dir", action="append", type=Path)
    mode.add_argument("--verify", action="store_true", help="verify against only the archive")
    args = parser.parse_args()
    os.umask(0o077)
    logs, pools = args.log_dir or [], []
    if not args.verify and not logs:
        logs, pools = default_log_inputs()
    report = run_archive(args.archive_dir, logs, pools, args.verify)
    print(json.dumps(report, ensure_ascii=False))
    return 1 if report["errors"] else 0


if __name__ == "__main__":
    raise SystemExit(main())
