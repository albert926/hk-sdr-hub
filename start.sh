#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")" && pwd)"
cd "$REPO_ROOT"

if [ ! -f "$REPO_ROOT/vendor/local/lib/librtlsdr.dylib" ] && [ ! -f "$REPO_ROOT/vendor/local/lib/librtlsdr.so" ]; then
  echo "Native V4L librtlsdr not found in vendor/local/lib. Running scripts/build_native_sdr.sh..."
  "$REPO_ROOT/scripts/build_native_sdr.sh"
fi

if [ ! -x "$REPO_ROOT/.venv/bin/uvicorn" ]; then
  echo "Python virtualenv missing at .venv. Creating and installing dependencies..."
  PYTHON_BIN="$(command -v python3)"
  "$PYTHON_BIN" -m venv "$REPO_ROOT/.venv"
  "$REPO_ROOT/.venv/bin/pip" install -r "$REPO_ROOT/backend/requirements.txt"
fi

if [ ! -f "$REPO_ROOT/frontend/dist/index.html" ]; then
  echo "Building frontend production bundle..."
  (cd "$REPO_ROOT/frontend" && npm run build)
fi

if [ "$(uname -s)" = "Darwin" ]; then
  export DYLD_LIBRARY_PATH="$REPO_ROOT/vendor/local/lib${DYLD_LIBRARY_PATH:+:$DYLD_LIBRARY_PATH}"
  LAN_IP="$(ipconfig getifaddr en0 2>/dev/null || ipconfig getifaddr en1 2>/dev/null || true)"
else
  export LD_LIBRARY_PATH="$REPO_ROOT/vendor/local/lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
  LAN_IP="$(hostname -I 2>/dev/null | awk '{print $1}' || true)"
fi

HOST="${HOST:-0.0.0.0}"
PORT="${PORT:-8080}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --relay)
      export HK_SDR_RELAY_URL="$2"
      shift 2
      ;;
    --host-name)
      export HK_SDR_HOST_NAME="$2"
      shift 2
      ;;
    *)
      shift
      ;;
  esac
done

echo "Starting HK SDR Hub:"
echo "  Local: http://localhost:${PORT}"
if [ -n "$LAN_IP" ]; then
  echo "  Phone / LAN: http://${LAN_IP}:${PORT}"
fi
if [ -n "${HK_SDR_RELAY_URL:-}" ]; then
  echo "  Outbound Relay Hub: ${HK_SDR_RELAY_URL}"
fi

exec "$REPO_ROOT/.venv/bin/uvicorn" backend.main:app --host "$HOST" --port "$PORT"
