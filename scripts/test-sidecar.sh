#!/usr/bin/env bash
# Runs every python/tests/test_*.py, each in its own process because the files stub modules in sys.modules.
# A new test file is picked up automatically. PYTHON overrides the interpreter.
set -u
cd "$(dirname "$0")/.." || exit 1
PYTHON="${PYTHON:-.venv/bin/python}"

failed=()
for file in python/tests/test_*.py; do
  module="${file%.py}"
  module="${module//\//.}"
  echo "== ${module}"
  "$PYTHON" -m unittest "$module" -v || failed+=("$module")
done

if [ "${#failed[@]}" -gt 0 ]; then
  echo "Failed: ${failed[*]}" >&2
  exit 1
fi
