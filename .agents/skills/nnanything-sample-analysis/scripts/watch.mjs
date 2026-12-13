// Foreground adapter. SQLite transactions and intake rules belong to triage.py.
import { watch, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

const options = process.argv.slice(2);
const notifyIndex = options.length === 3 && options[2] === "--notify-index";
if (notifyIndex) options.pop();
if (options.length && (options.length !== 2 || options[0] !== "--db"))
  throw new Error("usage: node watch.mjs [--db PATH]");

function triage(...args) {
  const result = spawnSync(
    "python3",
    [join(import.meta.dirname, "triage.py"), ...options, ...args],
    // Python commits before replying. Never truncate the committed batch.
    { encoding: "utf8", maxBuffer: Infinity },
  );
  if (result.error) throw result.error;
  if (![0, 2].includes(result.status)) throw new Error("TRIAGE_FAILED");
  return JSON.parse(result.stdout);
}

const emit = (record) => console.log(JSON.stringify(record));
const sources = Object.entries(triage("contract").sources);
const directory = join(homedir(), ".nn-node");
const files = new Map(
  sources.flatMap(([source, name]) =>
    [name, name + "-wal", name + "-journal"].map((file) => [file, source]),
  ),
);
const handles = new Map();
// macOS directory notifications can miss writes on an already open WAL.
function bindFiles(source) {
  for (const [file, owner] of files) {
    if (owner !== source) continue;
    const path = join(directory, file);
    const old = handles.get(file);
    try {
      const stat = statSync(path);
      if (old?.ino === stat.ino) continue;
      old?.watcher.close();
      const watcher = watch(path, (event) => {
        if (event === "rename") {
          watcher.close();
          if (handles.get(file)?.watcher === watcher) handles.delete(file);
        }
        notify(source);
      });
      watcher.on("error", (error) => {
        if (handles.get(file)?.watcher === watcher) handles.delete(file);
        reportError(source, error.code);
      });
      handles.set(file, { ino: stat.ino, watcher });
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      old?.watcher.close();
      handles.delete(file);
    }
  }
}
const unavailable = new Set();
function reportError(source, error) {
  unavailable.add(source);
  emit({ kind: "SOURCE_ERROR", source, error });
}
function ingest(source) {
  try {
    bindFiles(source);
  } catch (error) {
    return reportError(source, error.code);
  }
  const result = triage("ingest", source);
  if (result.error) return reportError(source, result.error);
  if (unavailable.delete(source)) emit({ kind: "SOURCE_RECOVERED", source });
  for (const event of result.events) emit(event);
}

// Subscribe before catch-up. Coalesce notifications, never poll the source.
const dirty = new Set();
let timer;
function notify(source) {
  dirty.add(source);
  if (!timer && dirty.size)
    timer = setTimeout(() => {
      timer = undefined;
      for (const source of dirty) ingest(source);
      dirty.clear();
    }, 50);
}
// Other triage processes can commit add/scan without touching a native DB.
if (notifyIndex) {
  const index = options[1];
  const names = new Set([
    basename(index),
    basename(index) + "-journal",
    basename(index) + "-wal",
  ]);
  let pending;
  const changed = () => {
    if (!pending)
      pending = setTimeout(() => {
        pending = undefined;
        emit({ kind: "INDEX_CHANGED" });
      }, 50);
  };
  watch(index, changed);
  watch(dirname(index), (_, file) => {
    if (!file || names.has(file)) changed();
  });
}
watch(directory, (_, file) => {
  if (!file) for (const [source] of sources) notify(source);
  else if (files.has(file)) notify(files.get(file));
});
for (const [source] of sources) ingest(source);
emit({ kind: "READY", unavailable: [...unavailable] });
