#!/usr/bin/env bash
set -euo pipefail

if [[ "${EUID}" -ne 0 ]]; then
  echo "Run with sudo: sudo $0"
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "${SCRIPT_DIR}/.." && pwd)"
RUN_USER="${SUDO_USER:-albert}"

echo "==> [1/5] Removing legacy non-Docker systemd services & processes..."
for svc in hk-sdr-relay hk-sdr-hub; do
  systemctl disable --now "${svc}" 2>/dev/null || true
  rm -f "/etc/systemd/system/${svc}.service"
done
systemctl daemon-reload || true
pkill -f "uvicorn backend.relay_server:app" 2>/dev/null || true
sleep 1

echo "==> [2/5] Ensuring ${RUN_USER} is in docker group..."
usermod -aG docker "${RUN_USER}" 2>/dev/null || true

echo "==> [3/5] Building and starting hk-sdr-relay Docker container on port 8090..."
mkdir -p "${REPO}/data"
docker build -f "${REPO}/Dockerfile.relay" -t hk-sdr-relay:latest "${REPO}"
docker rm -f hk-sdr-relay 2>/dev/null || true
ENV_ARGS=()
if [[ -f "${REPO}/.env" ]]; then
  ENV_ARGS+=(--env-file "${REPO}/.env")
fi
docker run -d \
  --name hk-sdr-relay \
  --restart unless-stopped \
  -p 8090:8090 \
  "${ENV_ARGS[@]}" \
  -v "${REPO}/data:/app/data" \
  hk-sdr-relay:latest

echo "==> [4/5] Opening port 8090/tcp & verifying Apache vhost proxy..."
if command -v ufw >/dev/null 2>&1; then
  ufw allow 8090/tcp || true
fi

for f in /etc/apache2/sites-available/sdr-hk-hub.conf /etc/apache2/sites-available/sdr-hk-hub-le-ssl.conf; do
  if [[ -f "$f" ]]; then
    sed -i -E "s#(http|ws)://[0-9a-zA-Z._-]+:[0-9]+#\1://127.0.0.1:8090#g" "$f"
  fi
done
if command -v apachectl >/dev/null 2>&1; then
  apachectl configtest
  systemctl reload apache2 || apachectl graceful
fi

echo "==> [5/5] Verifying Docker relay container & /api/status..."
for _ in $(seq 1 20); do
  if curl -fsS http://127.0.0.1:8090/api/status >/dev/null 2>&1; then
    break
  fi
  sleep 0.5
done

docker ps --filter name=hk-sdr-relay --format "table {{.Names}}\t{{.Status}}\t{{.Ports}}"
curl -fsS http://127.0.0.1:8090/api/status
echo ""
echo "DONE! hk-sdr-relay is running in Docker on port 8090 (https://sdr.alberttalkstech.com)."
