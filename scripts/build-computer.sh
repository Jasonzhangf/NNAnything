#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
out=${1:-dist/bin}
mkdir -p "$out"
src=lib/adapters/computer-use
table_engine="${HOME}/.cargo/bin/appsdk-table-engine"
if [ ! -x "$table_engine" ]; then
  echo "ERROR: appsdk-table-engine is not executable at $table_engine" >&2
  exit 1
fi
node -e '
  const fs = require("node:fs");
  const rules = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  if (!Array.isArray(rules) || rules.length === 0) throw new Error("operations.json must be a non-empty array");
  const seen = new Set();
  for (const r of rules) {
    if (!r || typeof r !== "object" || !r.when || typeof r.when !== "object" || Array.isArray(r.when)) {
      throw new Error("rule missing valid when object");
    }
    const key = JSON.stringify(Object.keys(r.when).sort().reduce((a, k) => (a[k] = r.when[k], a), {}));
    if (seen.has(key)) throw new Error("TABLE_RULE_AMBIGUOUS: duplicate rule key " + key);
    seen.add(key);
  }
' "$src/operations.json"
staging="$out/nn-computer.$$"
table_staging="$out/nn-computer.operations.json.$$"
trap 'rm -f "$staging" "$table_staging"' EXIT
swiftc "$src/main.swift" -o "$staging"
node scripts/lib/macos-codesign.mjs sign "$staging" org.nnanything.computer
cp "$src/operations.json" "$table_staging"
mv "$table_staging" "$out/nn-computer.operations.json"
mv "$staging" "$out/nn-computer"
