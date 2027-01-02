#!/usr/bin/env bash
# One-shot host release, Apple-signed seal, global ~/.nn-node install, and origin/main fast-forward script for nn-browser v2.2.
# Must be executed in a regular host macOS session where login Keychain (TeamIdentifier=7UH9F8D28A) and SSH/HTTPS git push are accessible.

set -euo pipefail

export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.cargo/bin:$PATH"
WORKTREE_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$WORKTREE_ROOT"

if [[ -n "$(git status --porcelain --untracked-files=normal)" ]]; then
  echo "ERROR: Worktree is dirty. Commit or stash changes before sealing release." >&2
  git status --short >&2
  exit 1
fi

if node application/browser-runner/install-global.mjs --skip-build --no-timer --no-skill --verify-source-only --from-commit HEAD >/dev/null 2>&1 \
  && node scripts/lib/macos-codesign.mjs verify dist/bin/nn-browser >/dev/null 2>&1; then
  echo "[1/4] HEAD ($(git rev-parse --short HEAD)) is already sealed with a valid Apple-signed dist/bin/nn-browser."
else
  SRC_SHA="$(git rev-parse HEAD)"
  echo "[1/4] Building & Apple-signing nn-browser at source revision ${SRC_SHA}..."
  NN_BUILD_GIT_SHA="$SRC_SHA" npm run build
  node scripts/lib/macos-codesign.mjs verify dist/bin/nn-browser

  echo "[2/4] Running governance & Round-2 closure regression gates..."
  "$HOME/.nn-node/bin/nn-code" check --scope scripts/native/
  NN_BROWSER_TEST_BIN="$WORKTREE_ROOT/dist/bin/nn-browser" \
    NN_BROWSER_BIN="$WORKTREE_ROOT/dist/bin/nn-browser" \
    node --test \
      tests/nn-browser-v22-round2-closures.test.mjs \
      tests/nn-browser-v21-realworld-hardening.test.mjs \
      tests/nn-browser-b5-foundry-chips.test.mjs

  NEW_DIST_SHA256="$(shasum -a 256 dist/bin/nn-browser | awk '{print $1}')"
  echo "[2b/4] Sealing DIST_SHA256=${NEW_DIST_SHA256} BUILT_REVISION=${SRC_SHA} in install-global.mjs..."
  node - "$NEW_DIST_SHA256" "$SRC_SHA" <<'EOF'
const fs = require("node:fs");
const [distSha, builtRev] = process.argv.slice(2);
const p = "application/browser-runner/install-global.mjs";
let txt = fs.readFileSync(p, "utf8");
txt = txt.replace(/export const DIST_SHA256 = "[0-9a-f]{64}";/, `export const DIST_SHA256 = "${distSha}";`);
txt = txt.replace(/export const BUILT_REVISION = "[0-9a-f]{7,40}";/, `export const BUILT_REVISION = "${builtRev}";`);
fs.writeFileSync(p, txt, "utf8");
EOF

  git add application/browser-runner/install-global.mjs
  git commit -m "chore(nn-browser): seal v2.2 Apple-signed binary digest & revision (${SRC_SHA:0:7})"
fi

SEAL_SHA="$(git rev-parse HEAD)"
echo "[3/4] Installing sealed nn-browser (${SEAL_SHA:0:7}) globally into ~/.nn-node & ~/.local/bin..."
node application/browser-runner/install-global.mjs --skip-build --from-commit HEAD

echo "[4/4] Fast-forwarding origin/main to ${SEAL_SHA}..."
git fetch origin main
if ! git merge-base --is-ancestor origin/main HEAD; then
  echo "ERROR: origin/main ($(git rev-parse --short origin/main)) has diverged from HEAD (${SEAL_SHA:0:7}); rebase or merge required before fast-forward." >&2
  exit 1
fi
git push origin HEAD:main

echo "=== SHIP COMPLETE ==="
"$HOME/.local/bin/nn-browser" --version
node scripts/lib/macos-codesign.mjs verify "$HOME/.nn-node/bin/nn-browser"
"$HOME/.local/bin/nn-browser" flywheel status
