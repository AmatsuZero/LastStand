#!/bin/sh
# Run a Python command in this repository's locked uv project without changing cwd.
set -eu
SCRIPT_DIR="$(CDPATH= cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(CDPATH= cd "$SCRIPT_DIR/.." && pwd)"
exec uv run --locked --project "$REPO_ROOT" "$@"
