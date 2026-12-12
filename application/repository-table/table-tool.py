"""Call the installed table skill on the exact bytes captured for this batch."""
import fcntl
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import stat
import sys


MAX_SOURCE_BYTES = 16 * 1024 * 1024


def serve():
    lock, executable, *args = sys.argv[2:]
    binding = json.loads(args[-1])
    # Both locks survive exec and cover socket unlink, listen and close. Never
    # unlink lock files: every contender must lock the same inode. Endpoint
    # ownership is independent of the database/workspace publication lock.
    locks = ((binding["socket"] + ".lock", 74), (lock, 73))
    acquired = []
    try:
        for path, busy in locks:
            fd = os.open(path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
            acquired.append(fd)
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                sys.exit(busy)
            os.ftruncate(fd, 0)
            os.write(fd, json.dumps({"socket": binding["socket"]}).encode("utf-8"))
            os.set_inheritable(fd, True)
        os.execv(executable, [executable, *args])
    finally:
        # Failed admission/exec releases partial acquisitions. After successful
        # exec the kernel releases both descriptors when the service exits.
        for fd in reversed(acquired):
            os.close(fd)


def capture(root_fd, path):
    parts = path.split("/")
    if any(part in ("", ".", "..") for part in parts):
        raise ValueError(f"invalid workspace path: {path}")
    directory = os.dup(root_fd)
    try:
        for part in parts[:-1]:
            child = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=directory)
            os.close(directory)
            directory = child
        fd = os.open(parts[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
        with os.fdopen(fd, "rb") as source:
            before = os.fstat(source.fileno())
            if not stat.S_ISREG(before.st_mode):
                raise ValueError(f"not a regular workspace file: {path}")
            data = source.read(MAX_SOURCE_BYTES + 1) if before.st_size <= MAX_SOURCE_BYTES else None
            after = os.fstat(source.fileno())
            return data, revision(before), revision(after)
    finally:
        os.close(directory)


def revision(info):
    return [str(getattr(info, key)) for key in ("st_dev", "st_ino", "st_size", "st_mtime_ns", "st_ctime_ns")]


def read_sources():
    """Return stable UTF-8 observations without loading or invoking the extractor."""
    root = Path(sys.argv[3])
    if not root.is_absolute():
        raise ValueError("expected an absolute workspace root")
    request = json.load(sys.stdin)
    mode = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    root_fd = os.open(root.anchor, mode)
    report = {}
    try:
        for part in root.parts[1:]:
            child = os.open(part, mode, dir_fd=root_fd)
            os.close(root_fd)
            root_fd = child
        actual = os.fstat(root_fd)
        if [str(actual.st_dev), str(actual.st_ino)] != request["rootIdentity"]:
            raise ValueError("workspace root changed before source capture")
        for path in request["paths"]:
            try:
                raw, before, after = capture(root_fd, path)
                if before != after:
                    raise ValueError("source changed during read")
                if raw is None or len(raw) > MAX_SOURCE_BYTES:
                    raise ValueError("source exceeds the capture byte limit")
                report[path] = {"source": raw.decode("utf-8"), "revision": after}
            except (OSError, ValueError) as error:
                report[path] = {"error": str(error)}
    finally:
        os.close(root_fd)
    print(json.dumps(report))


class CapturedPath(type(Path())):
    """A path with read_text supplied by the captured batch, so parsers never re-read live files."""
    texts = {}

    def read_text(self, encoding=None, errors=None):
        return self.texts[str(self)]


def run():
    spec = importlib.util.spec_from_file_location("table_tool", sys.argv[2])
    tool = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(tool)
    if sys.argv[1] == "policy":
        print(json.dumps({"extensions": sorted(tool.CODE_EXTS), "skip": sorted(tool.SKIP_DIRS)}))
        return
    root = Path(sys.argv[3])
    request = json.load(sys.stdin)
    entries = {}
    unstable = []
    root_fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        for path, expected in request["files"].items():
            try:
                raw, before, after = capture(root_fd, path)
            except (FileNotFoundError, NotADirectoryError):
                unstable.append(path)
                continue
            if before != expected or after != expected:
                unstable.append(path)
                continue
            if raw is None or len(raw) > MAX_SOURCE_BYTES:
                digests = request["digests"]
                entries[path] = {"digest": None, "unchanged": True} if path in digests and digests[path] is None else {
                    "digest": None, "sizeLimit": True,
                }
                continue
            digest = hashlib.sha256(raw).hexdigest()
            if digest == request["digests"].get(path):
                entries[path] = {"digest": digest, "unchanged": True}
                continue
            try:
                # Match Path.read_text newline normalization for the table parsers.
                text = raw.decode("utf-8")
            except UnicodeDecodeError:
                entries[path] = {"digest": digest, "encodingError": True}
                continue
            suffix = Path(path).suffix
            if path.startswith(".tables/") and suffix == ".md":
                meta, _ = tool.parse_frontmatter(text)
                module = str(meta.get("module") or Path(path).stem)
                tables = tool.parse_markdown_tables(text, path, module)
                entries[path] = {"digest": digest, "tables": tables, "meta": meta}
                continue
            entry = {"text": text} if suffix in request["textExtensions"] else {}
            if suffix in tool.CODE_EXTS or suffix in request["textExtensions"] and suffix != ".json":
                current = CapturedPath(root / path)
                CapturedPath.texts[str(current)] = text.replace("\r\n", "\n").replace("\r", "\n")
                try:
                    tables, errors = tool.extract_from_file_detailed(root, current)
                    candidates = tool.discover_codebase(CapturedPath(root), [path])
                    entries[path] = {
                        **entry, "digest": digest, "tables": {kind: rows for kind, rows in tables.items() if rows},
                        "errors": errors, "candidates": candidates,
                    }
                finally:
                    del CapturedPath.texts[str(current)]
            else:
                entries[path] = {**entry, "digest": digest}
    finally:
        os.close(root_fd)
    print(json.dumps({"entries": entries, "unstable": unstable}))


if __name__ == "__main__":
    {"serve": serve, "read-sources": read_sources}.get(sys.argv[1], run)()
