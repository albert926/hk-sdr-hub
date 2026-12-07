#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")" && pwd)"
cd "$REPO_ROOT"

if [ ! -f "$REPO_ROOT/vendor/local/lib/librtlsdr.dylib" ]; then
  echo "Native V4L librtlsdr not found in vendor/local/lib. Running scripts/build_native_sdr.sh..."
  "$REPO_ROOT/scripts/build_native_sdr.sh"
fi

if [ ! -x "$REPO_ROOT/.venv/bin/uvicorn" ]; then
  echo "Python virtualenv missing at .venv. Creating and installing dependencies..."
  /opt/homebrew/bin/python3 -m venv "$REPO_ROOT/.venv"
  "$REPO_ROOT/.venv/bin/pip" install -r "$REPO_ROOT/backend/requirements.txt"
fi

if [ ! -f "$REPO_ROOT/frontend/dist/index.html" ]; then
  echo "Building frontend production bundle..."
  (cd "$REPO_ROOT/frontend" && /usr/local/bin/npm run build)
fi

export DYLD_LIBRARY_PATH="$REPO_ROOT/vendor/local/lib${DYLD_LIBRARY_PATH:+:$DYLD_LIBRARY_PATH}"

echo "Starting HK SDR Hub on http://localhost:8080"
exec "$REPO_ROOT/.venv/bin/uvicorn" backend.main:app --host 127.0.0.1 --port 8080
