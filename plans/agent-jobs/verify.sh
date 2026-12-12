#!/usr/bin/env bash
set -euo pipefail

repo_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
ael_bin=${AEL_BIN:-ael}
lean_bin=${LEAN_BIN:-lean}

if ! command -v "$ael_bin" >/dev/null 2>&1; then
  printf 'AEL executable not found: %s (set AEL_BIN or add ael to PATH)\n' "$ael_bin" >&2
  exit 2
fi
if ! command -v "$lean_bin" >/dev/null 2>&1; then
  printf 'Lean executable not found: %s (set LEAN_BIN or add lean to PATH)\n' "$lean_bin" >&2
  exit 2
fi

tmp_root=$(mktemp -d "${TMPDIR:-/tmp}/agent-jobs.XXXXXX")
trap 'rm -rf "$tmp_root"' EXIT
clean_tree="$tmp_root/clean"
mkdir -p "$clean_tree"

python3 - "$repo_root" "$clean_tree" <<'PY'
import shutil
import sys
from pathlib import Path

source = Path(sys.argv[1])
target = Path(sys.argv[2])
ignored = {".git", "node_modules"}
shutil.copytree(
    source,
    target,
    dirs_exist_ok=True,
    ignore=lambda directory, names: [
        name for name in names
        if name in ignored or (Path(directory).name == ".ael" and name == ".gen")
    ],
)
PY

printf '%s\n' '== Lean policy =='
"$lean_bin" "$clean_tree/plans/agent-jobs/JobPolicy.lean"

printf '%s\n' '== AEL strict check (clean copy) =='
(
  cd "$clean_tree"
  "$ael_bin" check --strict --no-daemon
)

printf '%s\n' '== AEL forbidden-import negative case (isolated copy) =='
negative_tree="$tmp_root/negative"
cp -R "$clean_tree" "$negative_tree"
cat > "$negative_tree/packages/workshop-frontend/src/AgentJobBoundaryProbe.tsx" <<'TS'
import "../../workshop-backend/src/overseer";
TS
negative_log="$tmp_root/negative.log"
if (cd "$negative_tree" && "$ael_bin" check --strict --no-daemon) >"$negative_log" 2>&1; then
  printf '%s\n' 'Expected the forbidden import check to fail, but it passed.' >&2
  cat "$negative_log" >&2
  exit 1
fi
if ! grep -q 'arch/forbidden-dep' "$negative_log"; then
  printf '%s\n' 'The negative check failed for an unexpected reason:' >&2
  cat "$negative_log" >&2
  exit 1
fi
grep 'arch/forbidden-dep' "$negative_log"
printf '%s\n' 'Negative case rejected as expected.'
