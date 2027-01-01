#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
out=${1:-dist/bin}
mkdir -p "$out"
src=lib/adapters/computer-use
staging="$out/nn-computer.$$"
trap 'rm -f "$staging"' EXIT
swiftc "$src/main.swift" -o "$staging"
node scripts/lib/macos-codesign.mjs sign "$staging" org.nnanything.computer
mv "$staging" "$out/nn-computer"
cp "$src/operations.json" "$out/nn-computer.operations.json"
