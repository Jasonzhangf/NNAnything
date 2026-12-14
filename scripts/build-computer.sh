#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
out=${1:-dist/bin}
mkdir -p "$out"
src=lib/adapters/computer-use
swiftc "$src/main.swift" -o "$out/nn-computer"
cp "$src/operations.json" "$out/nn-computer.operations.json"
