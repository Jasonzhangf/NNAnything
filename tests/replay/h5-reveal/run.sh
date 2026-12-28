#!/usr/bin/env bash
# BUG-proj-cb4a27fd-0014: run.sh <red|green> <white|black>
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../../.." && pwd)
red=ebb2d5dc1b2e86de56eb8d2c8f06464fcfbcfaed
export NN_TEST_PLAYWRIGHT="${NN_TEST_PLAYWRIGHT:-${NN_BROWSER_PLAYWRIGHT:-$(npm root -g)/playwright}}"
export NN_BROWSER_MODEL="${NN_BROWSER_MODEL:-$HOME/.nn-node/models/nn-browser-policy.nnbin}"
case "$1" in
  red)
    work="${H5_CACHE:-$root/dist/h5-red-replay}"
    src="$work/$red"
    mkdir -p "$src"
    git -C "$root" archive "$red" | tar -x -C "$src"
    cargo build --bin nn-browser --manifest-path "$src/scripts/native/Cargo.toml" --target-dir "$work/target"
    export NN_BROWSER_BIN="$work/target/debug/nn-browser" ;;
  green) export NN_BROWSER_BIN="$root/dist/bin/nn-browser" ;;
  *) exit 2 ;;
esac
[[ -x "$NN_BROWSER_BIN" ]] || { echo "missing $NN_BROWSER_BIN; run npm run build" >&2; exit 2; }
node --test "$here/$2.test.mjs"
