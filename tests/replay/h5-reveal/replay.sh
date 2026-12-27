#!/usr/bin/env bash
# After npm run build, replay both failure witnesses before testing the fix.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
for route in white black; do
  rc=0
  output=$("$here/run.sh" red "$route" 2>&1) || rc=$?
  printf '%s\n' "$output"
  [[ $rc == 1 && $output == *ERR_ASSERTION* ]]
  case "$route" in
    white) [[ $output == *'true !== false'* ]] ;;
    black) [[ $output == *'+ []'* && $output == *'/results?search=loopback'* ]] ;;
  esac
done
"$here/run.sh" green white
"$here/run.sh" green black
